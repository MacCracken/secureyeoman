//! Database-backed task tests: the filtered history over `task.tasks` in the
//! TS shape, relabelling and deleting, and no made-up task on create.
//! Skipped unless `SY_TEST_DATABASE_URL` is set (see `common::db_state`).

#[allow(dead_code)]
mod common;

use axum::http::StatusCode;
use common::call;
use serde_json::json;
use sy_core::server::build_router;

#[tokio::test]
async fn task_history_is_filtered_relabelled_and_deleted() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let token = common::test_token("operator");
    // A type of its own keeps this test's rows apart from any others.
    let kind = format!("kind-{}", uuid::Uuid::now_v7());

    // 2023-11-13, -14 and -15, at noon UTC.
    let noon = 1_699_876_800_000i64;
    for (i, status) in ["completed", "failed", "completed"].iter().enumerate() {
        sqlx::query(
            "INSERT INTO task.tasks
               (id, type, name, description, input_hash, status, result_json,
                security_context_json, created_at)
             VALUES ($1 || '-' || $2, $1, 'Task ' || $2, 'about it', 'h', $3,
                     '{\"success\": true}', '{\"userId\": \"u\"}', $4)",
        )
        .bind(&kind)
        .bind(i.to_string())
        .bind(status)
        .bind(noon + i as i64 * 86_400_000)
        .execute(&pool)
        .await
        .unwrap();
    }
    let list = |query: &'static str| {
        let (app, token, kind) = (app.clone(), token.clone(), kind.clone());
        async move {
            let path = format!("/api/v1/tasks?type={kind}&{query}");
            let (status, body) = call(&app, &token, "GET", &path, None).await;
            assert_eq!(status, StatusCode::OK, "{query}: {body}");
            let ids: Vec<String> = body["tasks"]
                .as_array()
                .unwrap()
                .iter()
                .map(|t| t["id"].as_str().unwrap().rsplit('-').next().unwrap().into())
                .collect();
            (ids.join(","), body["total"].as_i64().unwrap())
        }
    };
    assert_eq!(list("").await, ("2,1,0".to_string(), 3));
    assert_eq!(list("status=failed").await, ("1".to_string(), 1));
    assert_eq!(list("from=2023-11-14").await, ("2,1".to_string(), 2));
    assert_eq!(list("to=1699963200000").await, ("1,0".to_string(), 2));
    // The total counts every match, not the page.
    assert_eq!(list("limit=1&offset=1").await, ("1".to_string(), 3));
    let (status, _) = call(&app, &token, "GET", "/api/v1/tasks?from=soon", None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let path = format!("/api/v1/tasks/{kind}-0");
    let (status, task) = call(&app, &token, "GET", &path, None).await;
    assert_eq!(status, StatusCode::OK, "{task}");
    assert_eq!(task["result"]["success"], true);
    assert_eq!(task["securityContext"]["userId"], "u");
    assert!(task.get("completedAt").is_none());

    let (status, updated) = call(
        &app,
        &token,
        "PUT",
        &path,
        Some(&json!({ "name": "Renamed", "description": "" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{updated}");
    assert_eq!(updated["name"], "Renamed");
    assert_eq!(updated["type"], kind.as_str());
    assert!(updated.get("description").is_none());
    let blank = json!({ "name": " " });
    let (status, _) = call(&app, &token, "PUT", &path, Some(&blank)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Nothing here executes tasks, so none is stored.
    let (status, refused) = call(
        &app,
        &token,
        "POST",
        "/api/v1/tasks",
        Some(&json!({ "name": "Run me", "type": kind })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_IMPLEMENTED);
    assert!(refused["error"].is_string() && refused["message"].is_string());
    assert_eq!(list("").await.1, 3);

    // A viewer reads the history but does not change it.
    let viewer = common::test_token("viewer");
    let (status, _) = call(&app, &viewer, "DELETE", &path, None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, deleted) = call(&app, &token, "DELETE", &path, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(deleted["success"], true);
    for (method, body) in [
        ("GET", None),
        ("DELETE", None),
        ("PUT", Some(json!({ "name": "x" }))),
    ] {
        let (status, _) = call(&app, &token, method, &path, body.as_ref()).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{method}");
    }
    sqlx::query("DELETE FROM task.tasks WHERE type = $1")
        .bind(&kind)
        .execute(&pool)
        .await
        .unwrap();
}
