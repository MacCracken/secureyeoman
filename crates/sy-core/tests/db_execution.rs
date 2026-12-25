//! Database-backed execution tests: sessions, history and approvals over the
//! shipped `execution` tables, and no pretended run. Skipped unless
//! `SY_TEST_DATABASE_URL` is set (see `common::db_state`).

#[allow(dead_code)]
mod common;

use axum::http::StatusCode;
use common::call;
use serde_json::json;
use sy_core::server::build_router;

#[tokio::test]
async fn sessions_and_history_are_listed_as_the_dashboard_reads_them() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let operator = common::test_token("operator");
    let session = uuid::Uuid::now_v7().to_string();
    sqlx::query("INSERT INTO execution.sessions (id, runtime) VALUES ($1, 'python')")
        .bind(&session)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO execution.history (id, session_id, code, exit_code, stdout, duration)
         VALUES ($1 || '-1', $1, 'print(1)', 3, '1', 12)",
    )
    .bind(&session)
    .execute(&pool)
    .await
    .unwrap();

    let sessions = "/api/v1/execution/sessions";
    let (status, list) = call(
        &app,
        &operator,
        "GET",
        &format!("{sessions}?limit=100"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{list}");
    assert!(list["total"].as_i64().unwrap() >= 1);
    let (_, one) = call(
        &app,
        &operator,
        "GET",
        &format!("{sessions}/{session}"),
        None,
    )
    .await;
    assert!(list["sessions"].as_array().unwrap().contains(&one));
    assert_eq!(one["runtime"], "python");
    assert_eq!(one["status"], "active");
    assert!(one["lastActivity"].as_i64().unwrap() > 1_700_000_000_000);

    let (status, history) = call(
        &app,
        &operator,
        "GET",
        &format!("/api/v1/execution/history?sessionId={session}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{history}");
    assert_eq!(history["total"], 1);
    let run = &history["executions"][0];
    assert_eq!(run["sessionId"], session.as_str());
    assert_eq!(run["exitCode"], 3);
    assert_eq!(run["stdout"], "1");
    assert_eq!(run["duration"], 12);
    assert_eq!(run["truncated"], false);
    assert!(run["createdAt"].is_i64());
}

#[tokio::test]
async fn a_pending_approval_is_decided_once() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let operator = common::test_token("operator");
    for (method, other, decision) in [
        ("POST", "DELETE", "approved"),
        ("DELETE", "POST", "rejected"),
    ] {
        let id = uuid::Uuid::now_v7().to_string();
        sqlx::query("INSERT INTO execution.approvals (id, request_id) VALUES ($1, 'req-1')")
            .bind(&id)
            .execute(&pool)
            .await
            .unwrap();
        let path = format!("/api/v1/execution/approve/{id}");
        let viewer = common::test_token("viewer");
        let (status, _) = call(&app, &viewer, method, &path, None).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let (status, decided) = call(&app, &operator, method, &path, None).await;
        assert_eq!(status, StatusCode::OK, "{decided}");
        let approval = &decided["approval"];
        assert_eq!(approval["id"], id.as_str());
        assert_eq!(approval["requestId"], "req-1");
        assert_eq!(approval["status"], decision);
        assert!(approval["resolvedAt"].is_i64());
        // Decided is decided, either way.
        for method in [method, other] {
            let (status, _) = call(&app, &operator, method, &path, None).await;
            assert_eq!(status, StatusCode::NOT_FOUND);
        }
        let stored: String =
            sqlx::query_scalar("SELECT status FROM execution.approvals WHERE id = $1")
                .bind(&id)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(stored, decision);
        let event = format!("execution_{decision}");
        common::audited_by(&pool, &event, "approvalId", &id).await;
    }
}

/// Nothing here runs code, so no run is recorded as started.
#[tokio::test]
async fn running_code_is_not_pretended() {
    let app = common::test_app();
    let operator = common::test_token("operator");
    let body = json!({ "runtime": "shell", "code": "ls" });
    let path = "/api/v1/execution/run";
    let (status, refused) = call(&app, &operator, "POST", path, Some(&body)).await;
    assert_eq!(status, StatusCode::NOT_IMPLEMENTED);
    assert!(refused["error"].is_string() && refused["message"].is_string());
    let (_, config) = call(&app, &operator, "GET", "/api/v1/execution/config", None).await;
    assert_eq!(config["config"]["enabled"], false);
}
