//! Database-backed test of the onboarding: what the dashboard's wizard and
//! `secureyeoman init` ask for and send. In a file of its own, because it
//! changes the agent's name and the active personality of the whole server.
//! Skipped unless `SY_TEST_DATABASE_URL` is set (see `common::db_state`).

#[allow(dead_code)]
mod common;

use axum::http::StatusCode;
use common::{call, test_token};
use serde_json::{Value, json};
use sy_core::db::soul;
use sy_core::server::build_router;

const STATUS: &str = "/api/v1/soul/onboarding/status";
const COMPLETE: &str = "/api/v1/soul/onboarding/complete";

#[tokio::test]
async fn onboarding_names_the_agent_and_gives_it_a_personality() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = test_token("admin");
    let status = async || {
        let (code, status) = call(&app, &admin, "GET", STATUS, None).await;
        assert_eq!(code, StatusCode::OK, "{status}");
        status
    };
    let complete = async |body: Value| call(&app, &admin, "POST", COMPLETE, Some(&body)).await;

    let previous = soul::get_agent_name(&pool).await.unwrap();
    sqlx::query("DELETE FROM soul.meta WHERE key = 'agent_name'")
        .execute(&pool)
        .await
        .unwrap();
    let before = status().await;
    assert_eq!(before["needed"], true);
    assert_eq!(before["agentName"], Value::Null);

    // Nothing of a refused request is kept, not even the name.
    let operator = test_token("operator");
    for bad in [
        json!({ "agentName": " " }),
        json!({ "agentName": "Vega", "name": "" }),
        json!({ "agentName": "Vega", "sex": "robot" }),
        json!({ "agentName": "Vega", "defaultModel": { "provider": "ollama" } }),
    ] {
        let (code, answer) = complete(bad.clone()).await;
        assert_eq!(code, StatusCode::BAD_REQUEST, "{bad}: {answer}");
        assert!(answer["error"].is_string());
    }
    let body = json!({});
    let viewer = test_token("viewer");
    let (code, _) = call(&app, &viewer, "POST", COMPLETE, Some(&body)).await;
    assert_eq!(code, StatusCode::FORBIDDEN);
    assert_eq!(status().await["needed"], true);

    // What the wizard sends.
    let wizard = json!({
        "agentName": "  Vega ",
        "name": "Vega",
        "description": "Knows the night sky",
        "traits": { "formality": "casual", "humor": "dry", "verbosity": "concise" },
        "sex": "unspecified",
        "voice": "",
        "preferredLanguage": "",
        "includeArchetypes": true,
        "systemPrompt": "You are Vega.",
        "defaultModel": { "provider": "anthropic", "model": "claude-sonnet-4-6" },
    });
    let (code, made) = call(&app, &operator, "POST", COMPLETE, Some(&wizard)).await;
    assert_eq!(code, StatusCode::CREATED, "{made}");
    assert_eq!(made["agentName"], "Vega");
    let personality = &made["personality"];
    for field in [
        "name",
        "description",
        "traits",
        "systemPrompt",
        "defaultModel",
    ] {
        assert_eq!(personality[field], wizard[field], "{field}");
    }
    assert_eq!(personality["isActive"], true);
    assert_eq!(personality["isDefault"], true);

    let after = status().await;
    assert_eq!(after["needed"], false);
    assert_eq!(after["agentName"], "Vega");
    assert_eq!(after["personality"]["id"], personality["id"]);
    let (_, name) = call(&app, &admin, "GET", "/api/v1/soul/agent-name", None).await;
    assert_eq!(name["agentName"], "Vega");

    // The command line leaves the prompt out, and may leave out everything.
    let cli = json!({ "agentName": "Rigel", "name": "Rigel Default", "traits": {} });
    let (code, made) = complete(cli).await;
    assert_eq!(code, StatusCode::CREATED, "{made}");
    let second = &made["personality"];
    assert_eq!(second["name"], "Rigel Default");
    assert_eq!(second["includeArchetypes"], false);
    let prompt = second["systemPrompt"].as_str().unwrap();
    assert!(prompt.starts_with("You are Rigel, a helpful"), "{prompt}");
    let (code, made) = call(&app, &admin, "POST", COMPLETE, None).await;
    assert_eq!(code, StatusCode::CREATED, "{made}");
    assert_eq!(made["agentName"], "FRIDAY");
    let third = &made["personality"];
    assert_eq!(third["name"], "FRIDAY");
    assert_eq!(third["includeArchetypes"], true);
    // Only the latest one answers.
    let path = |id: &Value| format!("/api/v1/soul/personalities/{}", id.as_str().unwrap());
    for earlier in [&personality["id"], &second["id"]] {
        let (_, row) = call(&app, &admin, "GET", &path(earlier), None).await;
        assert_eq!(row["isActive"], false);
        assert_eq!(row["isDefault"], false);
    }

    sqlx::query("DELETE FROM soul.personalities WHERE id = ANY($1)")
        .bind([personality, second, third].map(|p| p["id"].as_str().unwrap().to_string()))
        .execute(&pool)
        .await
        .unwrap();
    // A name alone is no agent.
    let any = soul::has_personality(&pool, "default").await.unwrap();
    assert_eq!(status().await["needed"], !any);
    if let Some(name) = previous {
        soul::set_agent_name(&pool, &name).await.unwrap();
    }
}

/// Servers up to 0.5.5 stored the name of the agent they set up where nothing
/// reads it. Such a server must not ask for an onboarding after the upgrade.
#[tokio::test]
async fn the_name_an_earlier_server_stored_is_found() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap();
    // Undone at the end.
    let mut tx = pool.begin().await.unwrap();
    sqlx::raw_sql(
        "DELETE FROM soul.meta WHERE key = 'agent_name';
         INSERT INTO soul.meta (key, value, updated_at) VALUES ('agentName', 'Lyra', 1)
         ON CONFLICT (key) DO UPDATE SET value = 'Lyra'",
    )
    .execute(&mut *tx)
    .await
    .unwrap();
    for _ in 0..2 {
        sqlx::raw_sql(common::migration_section("Agent name"))
            .execute(&mut *tx)
            .await
            .unwrap();
        let names: Vec<(String, String)> = sqlx::query_as(
            "SELECT key, value FROM soul.meta WHERE key IN ('agentName', 'agent_name')",
        )
        .fetch_all(&mut *tx)
        .await
        .unwrap();
        assert_eq!(names, [("agent_name".to_string(), "Lyra".to_string())]);
    }
}
