//! Database-backed tests of outbound webhook subscriptions and webhook
//! transform rules over the shipped tables. Skipped unless
//! `SY_TEST_DATABASE_URL` is set (see `common::db_state`).

#[allow(dead_code)]
mod common;

use axum::http::StatusCode;
use common::{call, test_app, test_token};
use serde_json::{Value, json};
use sy_core::server::build_router;

#[tokio::test]
async fn outbound_webhooks_are_kept_and_their_secret_is_not_told() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let operator = test_token("operator");
    let all = "/api/v1/outbound-webhooks";

    for bad in [
        json!({ "url": "https://hooks.example/in" }),
        json!({ "name": "x" }),
        json!({ "name": " ", "url": "https://hooks.example/in" }),
        json!({ "name": "x", "url": "http://169.254.169.254/latest" }),
        json!({ "name": "x", "url": "https://hooks.example/in", "events": ["moon.rise"] }),
    ] {
        let (status, answer) = call(&app, &operator, "POST", all, Some(&bad)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}: {answer}");
    }
    let body = json!({
        "name": "CI", "url": "https://hooks.example/in", "secret": "hush",
        "events": ["message.inbound"],
    });
    let (status, made) = call(&app, &operator, "POST", all, Some(&body)).await;
    assert_eq!(status, StatusCode::CREATED, "{made}");
    let webhook = &made["webhook"];
    assert_eq!(webhook["name"], "CI");
    assert_eq!(webhook["events"], json!(["message.inbound"]));
    assert_eq!(webhook["enabled"], true);
    assert_eq!(webhook["consecutiveFailures"], 0);
    assert_eq!(webhook["hasSecret"], true);
    assert!(!made.to_string().contains("hush"));
    let id = webhook["id"].as_str().unwrap().to_string();
    let path = format!("{all}/{id}");

    let secret = async || {
        sqlx::query_scalar::<_, Option<String>>(
            "SELECT secret FROM public.outbound_webhooks WHERE id = $1",
        )
        .bind(&id)
        .fetch_one(&pool)
        .await
        .unwrap()
    };
    let (status, changed) = call(
        &app,
        &operator,
        "PUT",
        &path,
        Some(&json!({ "enabled": false })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{changed}");
    assert_eq!(changed["webhook"]["enabled"], false);
    assert_eq!(changed["webhook"]["url"], "https://hooks.example/in");
    assert_eq!(secret().await.as_deref(), Some("hush"));
    let clear = json!({ "secret": null, "events": [] });
    let (_, changed) = call(&app, &operator, "PUT", &path, Some(&clear)).await;
    assert_eq!(changed["webhook"]["hasSecret"], false);
    assert_eq!(changed["webhook"]["events"], json!([]));
    assert_eq!(secret().await, None);

    let listed = async |query: &str| {
        let (status, list) = call(&app, &operator, "GET", &format!("{all}{query}"), None).await;
        assert_eq!(status, StatusCode::OK, "{list}");
        let rows = list["webhooks"].as_array().unwrap();
        assert_eq!(list["total"], rows.len());
        rows.iter().any(|w| w["id"] == id.as_str())
    };
    assert!(listed("").await);
    assert!(listed("?enabled=false").await);
    assert!(!listed("?enabled=true").await);

    // Nothing delivers them, so a test cannot be "dispatched".
    let test = format!("{path}/test");
    let (status, _) = call(&app, &operator, "POST", &test, None).await;
    assert_eq!(status, StatusCode::NOT_IMPLEMENTED);

    let (status, _) = call(&app, &test_token("viewer"), "DELETE", &path, None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = call(&app, &operator, "DELETE", &path, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    for method in ["GET", "DELETE"] {
        let (status, gone) = call(&app, &operator, method, &path, None).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(gone["error"], "Outbound webhook not found");
    }
}

#[tokio::test]
async fn transform_rules_apply_by_priority_and_integration() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let app = build_router(state);
    let operator = test_token("operator");
    let all = "/api/v1/webhook-transforms";
    let integration = format!("int-{}", uuid::Uuid::now_v7());
    let create = async |body: Value| {
        let (status, made) = call(&app, &operator, "POST", all, Some(&body)).await;
        assert_eq!(status, StatusCode::CREATED, "{made}");
        made["rule"].clone()
    };
    let extract = json!([{ "field": "text", "path": "$.pull_request.title", "default": "-" }]);
    let late = create(json!({
        "integrationId": integration, "name": "late", "extractRules": extract,
        "template": "{{text}}", "matchEvent": "pull_request",
    }))
    .await;
    assert_eq!(late["priority"], 100);
    assert_eq!(late["extractRules"], extract);
    assert_eq!(late["matchEvent"], "pull_request");
    let early =
        create(json!({ "integrationId": integration, "name": "early", "priority": 1 })).await;
    let global = create(json!({ "name": "global", "enabled": false })).await;
    assert_eq!(global["integrationId"], Value::Null);
    let elsewhere = create(json!({ "integrationId": "another", "name": "elsewhere" })).await;

    let ids = async |query: &str| -> Vec<Value> {
        let path = format!("{all}?integrationId={integration}{query}");
        let (status, list) = call(&app, &operator, "GET", &path, None).await;
        assert_eq!(status, StatusCode::OK, "{list}");
        let rules = list["rules"].as_array().unwrap();
        assert_eq!(list["total"], rules.len());
        rules.iter().map(|r| r["id"].clone()).collect()
    };
    let listed = ids("").await;
    let place = |rule: &Value| listed.iter().position(|id| *id == rule["id"]);
    assert!(place(&early).unwrap() < place(&late).unwrap());
    assert!(place(&global).is_some());
    assert!(place(&elsewhere).is_none());
    assert!(!ids("&enabled=true").await.contains(&global["id"]));

    let path = format!("{all}/{}", late["id"].as_str().unwrap());
    let changes = json!({ "matchEvent": null, "priority": 0 });
    let (status, changed) = call(&app, &operator, "PUT", &path, Some(&changes)).await;
    assert_eq!(status, StatusCode::OK, "{changed}");
    assert_eq!(changed["rule"]["matchEvent"], Value::Null);
    assert_eq!(changed["rule"]["priority"], 0);
    assert_eq!(changed["rule"]["template"], "{{text}}");
    assert_eq!(changed["rule"]["extractRules"], extract);

    for bad in [
        json!({}),
        json!({ "name": "x", "extractRules": [{ "field": "text", "path": "title" }] }),
    ] {
        let (status, _) = call(&app, &operator, "POST", all, Some(&bad)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
    }
    for rule in [&late, &early, &global, &elsewhere] {
        let path = format!("{all}/{}", rule["id"].as_str().unwrap());
        let (status, _) = call(&app, &operator, "DELETE", &path, None).await;
        assert_eq!(status, StatusCode::NO_CONTENT);
        let (status, _) = call(&app, &operator, "GET", &path, None).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }
}

/// `fetchWebhookTimeline`: an empty list, not an error, as no webhook of a
/// CI system is received here.
#[tokio::test]
async fn the_webhook_timeline_is_empty() {
    let path = "/api/v1/webhooks/timeline?provider=github&limit=10";
    let (status, answer) = call(&test_app(), &test_token("admin"), "GET", path, None).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!(answer, json!({ "events": [], "total": 0 }));
}
