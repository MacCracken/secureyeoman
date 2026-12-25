//! Integration tests for the health endpoint.

#[allow(dead_code)]
mod common;

use axum::body::Body;
use axum::http::Request;

#[tokio::test]
async fn health_returns_200() {
    let app = common::test_app();
    let (status, _) = common::send(app, Request::get("/health").body(Body::empty()).unwrap()).await;
    assert_eq!(status, 200);
}

#[tokio::test]
async fn health_returns_json_with_status_field() {
    let app = common::test_app();
    let (_, body) = common::send(app, Request::get("/health").body(Body::empty()).unwrap()).await;
    let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
    // Without DB, status is "degraded" — but the field must exist
    assert!(json.get("status").is_some());
}

#[tokio::test]
async fn without_a_database_the_server_is_alive_but_not_ready() {
    let get = async |path: &str| {
        let req = Request::get(path).body(Body::empty()).unwrap();
        let (status, body) = common::send(common::test_app(), req).await;
        (status.as_u16(), common::json(&body))
    };
    let (status, body) = get("/health/ready").await;
    assert_eq!(status, 503, "{body}");
    assert_eq!(body["checks"]["database"], false);
    assert_eq!(get("/health/live").await.0, 200);

    let (status, body) = get("/health").await;
    assert_eq!((status, &body["status"]), (200, &"degraded".into()));
    // Milliseconds, which is what the dashboard divides by 1000.
    assert!(body["uptime"].is_u64(), "{body}");
    // Nothing here knows how the MCP service is doing.
    assert!(body["checks"].get("mcp").is_none(), "{body}");
}

#[tokio::test]
async fn health_does_not_require_auth() {
    let app = common::test_app();
    let (status, _) = common::send(app, Request::get("/health").body(Body::empty()).unwrap()).await;
    // Should not be 401 — health is a public route
    assert_ne!(status, 401);
}
