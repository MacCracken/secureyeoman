//! What a starting server does with the work a stopped one left behind. Runs
//! the `sy-core` binary, and is the only test here: that applies the
//! migrations, which other tests of the same database would get in the way of.
//! Skipped unless `SY_TEST_DATABASE_URL` is set (see `common::db_state`).

#[allow(dead_code)]
mod common;

use std::process::{Child, Command, Stdio};
use std::time::Duration;

/// Stopped also when the test fails.
struct Server(Child);

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[tokio::test]
async fn a_starting_server_fails_only_what_nobody_executes() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap();
    let tag = uuid::Uuid::now_v7();
    let [profile, left, elsewhere] =
        ["profile", "left", "elsewhere"].map(|name| format!("{name}-{tag}"));
    sqlx::query("INSERT INTO agents.profiles (id, name, system_prompt) VALUES ($1, $1, 'p')")
        .bind(&profile)
        .execute(pool)
        .await
        .unwrap();
    // With a personality there, the server does not seed its defaults.
    sqlx::query(
        "INSERT INTO soul.personalities (id, name, created_at, updated_at) VALUES ($1, $1, 1, 1)",
    )
    .bind(&profile)
    .execute(pool)
    .await
    .unwrap();
    // One whose server stopped, and one another server still works on.
    for (id, lease) in [(&left, "-1 second"), (&elsewhere, "1 hour")] {
        sqlx::query("INSERT INTO agents.run_leases VALUES ($1, now() + $2::text::interval)")
            .bind(id)
            .bind(lease)
            .execute(pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO agents.delegations
                 (id, profile_id, task, status, token_budget, timeout_ms, started_at)
             VALUES ($1, $2, 't', 'running', 1, 1, now() - INTERVAL '1 hour')",
        )
        .bind(id)
        .bind(&profile)
        .execute(pool)
        .await
        .unwrap();
    }

    let server = Command::new(env!("CARGO_BIN_EXE_sy-core"))
        .env_clear()
        .env(
            "DATABASE_URL",
            std::env::var("SY_TEST_DATABASE_URL").unwrap(),
        )
        .env("SECUREYEOMAN_HOST", "127.0.0.1")
        .env("SECUREYEOMAN_PORT", "0")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(Server)
        .unwrap();
    let read = async |id: &str| -> (String, Option<String>) {
        sqlx::query_as("SELECT status, error FROM agents.delegations WHERE id = $1")
            .bind(id)
            .fetch_one(pool)
            .await
            .unwrap()
    };
    for _ in 0..1200 {
        if read(&left).await.0 != "running" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    drop(server);
    let interrupted = Some(sy_core::db::runs::INTERRUPTED.to_string());
    assert_eq!(read(&left).await, ("failed".to_string(), interrupted));
    assert_eq!(read(&elsewhere).await, ("running".to_string(), None));

    for (sql, ids) in [
        (
            "DELETE FROM agents.run_leases WHERE run_id = ANY($1)",
            vec![&left, &elsewhere],
        ),
        (
            "DELETE FROM agents.delegations WHERE profile_id = ANY($1)",
            vec![&profile],
        ),
        (
            "DELETE FROM agents.profiles WHERE id = ANY($1)",
            vec![&profile],
        ),
        (
            "DELETE FROM soul.personalities WHERE id = ANY($1)",
            vec![&profile],
        ),
    ] {
        sqlx::query(sql).bind(ids).execute(pool).await.unwrap();
    }
}
