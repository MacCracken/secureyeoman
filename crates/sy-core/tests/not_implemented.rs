//! What this server cannot do says so: 501 with an `error` and a `message`,
//! never a made-up success.

#[allow(dead_code)]
mod common;

use axum::http::StatusCode;

#[tokio::test]
async fn unbuilt_features_answer_501() {
    let app = common::test_app();
    let admin = common::test_token("admin");
    for (method, path, body) in [
        ("POST", "/api/v1/editor/search", Some("{}")),
        ("POST", "/api/v1/editor/replace", Some("{}")),
        ("POST", "/api/v1/admin/backups", Some(r#"{"label":"x"}"#)),
        ("POST", "/api/v1/admin/backup/backups", Some("{}")),
        (
            "POST",
            "/api/v1/admin/backups/1/restore",
            Some(r#"{"confirm":"RESTORE"}"#),
        ),
        ("GET", "/api/v1/admin/backups/1/download", None),
        (
            "PATCH",
            "/api/v1/admin/settings",
            Some(r#"{"maintenanceMode":true}"#),
        ),
        (
            "POST",
            "/api/v1/mcp/tools/call",
            Some(r#"{"toolName":"x","serverId":"y","args":{}}"#),
        ),
        ("POST", "/api/v1/terminal/execute", Some("{}")),
        ("GET", "/api/v1/terminal/tech-stack", None),
    ] {
        let req = common::authed_request(method, path, &admin, body);
        let (status, body) = common::send(app.clone(), req).await;
        let text = String::from_utf8_lossy(&body);
        assert_eq!(
            status,
            StatusCode::NOT_IMPLEMENTED,
            "{method} {path}: {text}"
        );
        let body = common::json(&body);
        assert_eq!(body["error"], "Not implemented", "{method} {path}");
        assert!(
            body["message"]
                .as_str()
                .is_some_and(|m| m.ends_with("is not implemented on this server yet")),
            "{method} {path}: {text}"
        );
    }
}

#[tokio::test]
async fn the_terminal_reports_itself_unavailable() {
    let (status, body) = common::send(
        common::test_app(),
        common::authed_get("/api/v1/terminal/health", &common::test_token("admin")),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(common::json(&body)["sandboxAvailable"], false);
}
