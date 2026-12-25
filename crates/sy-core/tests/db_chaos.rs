//! Database-backed tests of chaos experiments over the shipped `chaos`
//! tables. Skipped unless `SY_TEST_DATABASE_URL` is set (see
//! `common::db_state`).

#[allow(dead_code)]
mod common;

use axum::http::StatusCode;
use common::{call, test_token};
use serde_json::json;
use sy_core::server::build_router;

#[tokio::test]
async fn experiments_are_drafted_and_none_pretends_to_run() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = test_token("admin");
    let all = "/api/v1/chaos/experiments";
    let rule = json!({
        "id": "r1", "name": "Slow provider", "targetType": "ai_provider", "targetId": "openai",
        "fault": { "type": "latency", "minMs": 100, "maxMs": 500 },
    });
    let mut unknown_target = rule.clone();
    unknown_target["targetType"] = json!("moon");
    let mut unknown_fault = rule.clone();
    unknown_fault["fault"] = json!({ "type": "gremlins" });
    for bad in [
        json!({ "name": "x", "rules": [] }),
        json!({ "name": "", "rules": [rule] }),
        json!({ "name": "x", "rules": [rule, rule] }),
        json!({ "name": "x", "rules": [unknown_target] }),
        json!({ "name": "x", "rules": [unknown_fault] }),
        json!({ "name": "x", "rules": [rule], "durationMs": 5 }),
    ] {
        let (status, answer) = call(&app, &admin, "POST", all, Some(&bad)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}: {answer}");
    }
    let body = json!({ "name": "Provider drill", "rules": [rule], "durationMs": 5000 });
    let (status, made) = call(&app, &admin, "POST", all, Some(&body)).await;
    assert_eq!(status, StatusCode::CREATED, "{made}");
    assert_eq!(made["status"], "draft");
    assert_eq!(made["createdBy"], "test-user-1");
    assert_eq!(made["rollbackOnFailure"], true);
    assert_eq!(made["rules"][0]["fault"]["maxMs"], 500);
    assert_eq!(made["rules"][0]["probability"], 1.0);
    let id = made["id"].as_str().unwrap().to_string();
    let path = format!("{all}/{id}");

    let (_, list) = call(
        &app,
        &admin,
        "GET",
        &format!("{all}?status=draft&limit=200"),
        None,
    )
    .await;
    assert!(list["total"].as_i64().unwrap() >= 1);
    assert!(
        list["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["id"] == id.as_str())
    );

    for action in ["run", "schedule"] {
        let run = format!("{path}/{action}");
        let (status, answer) = call(&app, &admin, "POST", &run, None).await;
        assert_eq!(status, StatusCode::NOT_IMPLEMENTED, "{answer}");
    }
    let (status, _) = call(&app, &admin, "POST", &format!("{path}/abort"), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (_, unchanged) = call(&app, &admin, "GET", &path, None).await;
    assert_eq!(unchanged["status"], "draft");
    assert_eq!(unchanged["startedAt"], 0);

    // A run the TypeScript gateway recorded.
    sqlx::query(
        "INSERT INTO chaos.experiment_results (id, experiment_id, status, duration_ms, summary)
         VALUES ($1 || '-r', $1, 'passed', 4200, 'held up')",
    )
    .bind(&id)
    .execute(&pool)
    .await
    .unwrap();
    let results = format!("{path}/results");
    let (_, runs) = call(&app, &admin, "GET", &results, None).await;
    assert_eq!(runs["total"], 1);
    assert_eq!(runs["items"][0]["experimentId"], id.as_str());
    assert_eq!(runs["items"][0]["durationMs"], 4200);

    let (status, _) = call(&app, &admin, "DELETE", &path, None).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = call(&app, &admin, "GET", &path, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (_, runs) = call(&app, &admin, "GET", &results, None).await;
    assert_eq!(runs["total"], 0);
}
