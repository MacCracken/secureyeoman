//! Database-backed tests of capture consent and browser sessions over the
//! shipped tables, and of the desktop and video routes that have no engine.
//! Skipped unless `SY_TEST_DATABASE_URL` is set (see `common::db_state`).

#[allow(dead_code)]
mod common;

use axum::http::StatusCode;
use common::{call, test_app, test_token, test_token_for};
use serde_json::{Value, json};
use sy_core::server::build_router;

const CONSENT: &str = "/api/v1/capture/consent";

#[tokio::test]
async fn consent_is_asked_answered_and_withdrawn() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let subject_id = format!("subject-{}", uuid::Uuid::now_v7());
    let subject = test_token_for(&subject_id, "admin");
    let asker = test_token_for("asker", "admin");
    let ask = async |timeout_ms: u32| {
        let body = json!({
            "userId": subject_id, "timeoutMs": timeout_ms,
            "scope": { "resource": "capture.screen", "duration": 120, "purpose": "Support call" },
        });
        let path = format!("{CONSENT}/request");
        let (status, asked) = call(&app, &asker, "POST", &path, Some(&body)).await;
        assert_eq!(status, StatusCode::CREATED, "{asked}");
        asked
    };
    let pending = async |token: &str| -> Vec<Value> {
        let (status, list) = call(&app, token, "GET", &format!("{CONSENT}/pending"), None).await;
        assert_eq!(status, StatusCode::OK, "{list}");
        list["consents"].as_array().unwrap().clone()
    };

    let asked = ask(4_000_000).await;
    assert_eq!(asked["status"], "pending");
    assert_eq!(asked["requestedBy"], "asker");
    assert_eq!(asked["scope"]["duration"], 120);
    let open_for = asked["expiresAt"].as_i64().unwrap() - asked["requestedAt"].as_i64().unwrap();
    assert_eq!(open_for, 300_000, "capped at five minutes");
    let waiting = pending(&subject).await;
    assert_eq!(waiting.len(), 1);
    assert_eq!(waiting[0]["id"], asked["id"]);
    assert!(pending(&asker).await.iter().all(|c| c["id"] != asked["id"]));

    let id = asked["id"].as_str().unwrap();
    let act = async |token: &str, action: &str, body: Option<&Value>| {
        call(
            &app,
            token,
            "POST",
            &format!("{CONSENT}/{id}/{action}"),
            body,
        )
        .await
    };
    // Whoever asks cannot answer.
    let (status, _) = act(&asker, "grant", None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = act(&subject, "revoke", None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, granted) = act(&subject, "grant", None).await;
    assert_eq!(status, StatusCode::OK, "{granted}");
    assert_eq!(granted["status"], "granted");
    assert!(granted["grantedAt"].as_i64().unwrap() >= granted["requestedAt"].as_i64().unwrap());
    let (status, again) = act(&subject, "deny", None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(again["error"], "Consent is granted, not pending");
    let (_, revoked) = act(&subject, "revoke", None).await;
    assert_eq!(revoked["status"], "revoked");
    assert!(pending(&subject).await.is_empty());
    let who = common::audited_by(&pool, "consent:granted", "consentId", id).await;
    assert_eq!(who, subject_id);

    // A refusal, with its reason.
    let refused = ask(60_000).await;
    let deny = format!("{CONSENT}/{}/deny", refused["id"].as_str().unwrap());
    let reason = json!({ "reason": "Not now" });
    let (status, denied) = call(&app, &subject, "POST", &deny, Some(&reason)).await;
    assert_eq!(
        (status, &denied["status"]),
        (StatusCode::OK, &json!("denied"))
    );

    // One nobody answered in time.
    let late = ask(0).await;
    let path = format!("{CONSENT}/{}", late["id"].as_str().unwrap());
    let (_, read) = call(&app, &subject, "GET", &path, None).await;
    assert_eq!(read["status"], "expired");
    assert!(pending(&subject).await.is_empty());
    let (status, answer) = call(&app, &subject, "POST", &format!("{path}/grant"), None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(answer["error"], "Consent is expired, not pending");

    for missing in ["not-a-uuid", "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b"] {
        let (status, _) = call(&app, &subject, "GET", &format!("{CONSENT}/{missing}"), None).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{missing}");
    }
    for bad in [
        json!({}),
        json!({ "scope": { "resource": "capture.screen" } }),
        json!({ "scope": { "resource": "the.moon", "purpose": "p" } }),
    ] {
        let path = format!("{CONSENT}/request");
        let (status, _) = call(&app, &asker, "POST", &path, Some(&bad)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
    }
    let operator = test_token("operator");
    let (status, _) = call(&app, &operator, "GET", &format!("{CONSENT}/pending"), None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

/// `BrowserAutomationPage`. One test, as `exposeBrowser` is one setting for
/// the whole server.
#[tokio::test]
async fn browser_sessions_are_listed_when_the_browser_is_exposed() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let operator = test_token("operator");
    let expose = async |on: bool| {
        let body = json!({ "exposeBrowser": on });
        let (status, _) = call(&app, &operator, "PATCH", "/api/v1/mcp/config", Some(&body)).await;
        assert_eq!(status, StatusCode::OK);
    };
    let sessions = "/api/v1/browser/sessions";
    let tool = format!("browser_{}", uuid::Uuid::now_v7().simple());
    for (n, status, closed) in [(1, "active", false), (2, "failed", true)] {
        sqlx::query(
            "INSERT INTO browser.sessions (id, status, url, title, viewport_w, viewport_h,
                tool_name, duration_ms, closed_at)
             VALUES ($1 || $2::text, $3, 'https://example.com', 'Example', 1280, 720, $1, 42,
                CASE WHEN $4 THEN now() - interval '1 day' END)",
        )
        .bind(&tool)
        .bind(n)
        .bind(status)
        .bind(closed)
        .execute(&pool)
        .await
        .unwrap();
    }

    expose(false).await;
    for path in ["/api/v1/browser/config", sessions] {
        let (status, _) = call(&app, &operator, "GET", path, None).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{path}");
    }
    expose(true).await;
    let (_, config) = call(&app, &operator, "GET", "/api/v1/browser/config", None).await;
    assert_eq!(config, json!({ "exposeBrowser": true }));

    let list = format!("{sessions}?toolName={tool}");
    let (status, page) = call(&app, &operator, "GET", &format!("{list}&limit=1"), None).await;
    assert_eq!(status, StatusCode::OK, "{page}");
    assert_eq!(page["total"], 2);
    assert_eq!(page["sessions"].as_array().unwrap().len(), 1);
    let (_, active) = call(
        &app,
        &operator,
        "GET",
        &format!("{list}&status=active"),
        None,
    )
    .await;
    assert_eq!(active["total"], 1);
    let session = &active["sessions"][0];
    assert_eq!(session["toolName"], tool.as_str());
    assert_eq!(session["viewportW"], 1280);
    assert_eq!(session["durationMs"], 42);
    assert!(session["createdAt"].as_str().unwrap().contains('T'));

    let close = format!("{sessions}/{tool}1/close");
    let (status, closed) = call(&app, &operator, "POST", &close, None).await;
    assert_eq!(status, StatusCode::OK, "{closed}");
    assert_eq!(closed["status"], "closed");
    assert!(closed["closedAt"].is_string());
    let failed = format!("{sessions}/{tool}2");
    let (_, before) = call(&app, &operator, "GET", &failed, None).await;
    let (_, after) = call(&app, &operator, "POST", &format!("{failed}/close"), None).await;
    assert_eq!(after, before, "how it ended stays");
    let (status, _) = call(&app, &operator, "GET", &format!("{sessions}/none"), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let (_, stats) = call(&app, &operator, "GET", &format!("{sessions}/stats"), None).await;
    assert!(stats["failed"].as_i64().unwrap() >= 1);
    assert!(stats["total"].as_i64() >= stats["failed"].as_i64());
    expose(false).await;
}

/// The MCP desktop tools, and streaming: nothing is queued or listed as if it
/// could be done.
#[tokio::test]
async fn there_is_no_desktop_and_no_camera() {
    let app = test_app();
    let admin = test_token("admin");
    for (method, path) in [
        ("POST", "desktop/screenshot"),
        ("GET", "desktop/windows"),
        ("GET", "desktop/displays"),
        ("POST", "desktop/mouse/click"),
        ("GET", "desktop/clipboard"),
        ("POST", "desktop/recording/start"),
        ("POST", "desktop/recording/stop"),
        ("POST", "video/stream/start"),
    ] {
        let path = format!("/api/v1/{path}");
        let body = (method == "POST").then(|| json!({ "source": "local_screen" }));
        let (status, answer) = call(&app, &admin, method, &path, body.as_ref()).await;
        assert_eq!(status, StatusCode::NOT_IMPLEMENTED, "{path}: {answer}");
        assert!(answer["message"].is_string(), "{path}");
    }
    for (path, list) in [
        ("desktop/recording/active", "recordings"),
        ("video/stream/sessions", "sessions"),
    ] {
        let (_, answer) = call(&app, &admin, "GET", &format!("/api/v1/{path}"), None).await;
        assert_eq!(answer[list], json!([]), "{path}");
    }
}
