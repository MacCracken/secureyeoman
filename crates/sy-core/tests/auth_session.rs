//! Integration tests for the session lifecycle (refresh, logout, self-service
//! routes) and for which auth routes are public.

#[allow(dead_code)]
mod common;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use sy_core::server::build_router;

fn post_json(path: &str, body: &str) -> Request<Body> {
    Request::post(path)
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap()
}

fn json(body: &[u8]) -> serde_json::Value {
    serde_json::from_slice(body).unwrap()
}

// ── Public vs. protected auth routes ─────────────────────────────────────

#[tokio::test]
async fn oauth_token_management_requires_authentication() {
    // `/api/v1/auth/oauth/` used to be a public *prefix*, which also exposed
    // the token-management routes that live under it.
    for req in [
        Request::get("/api/v1/auth/oauth/tokens").body(Body::empty()),
        Request::get("/api/v1/auth/oauth/tokens/abc").body(Body::empty()),
        Request::delete("/api/v1/auth/oauth/tokens/abc").body(Body::empty()),
        Request::post("/api/v1/auth/oauth/tokens/abc/refresh").body(Body::empty()),
        Request::post("/api/v1/auth/oauth/reload").body(Body::empty()),
    ] {
        let req = req.unwrap();
        let what = format!("{} {}", req.method(), req.uri());
        let (status, _) = common::send(common::test_app(), req).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{what}");
    }
    let (status, _) = common::send(
        common::test_app(),
        post_json("/api/v1/auth/oauth/disconnect", r#"{"provider":"github"}"#),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn oauth_sign_in_flow_stays_public() {
    for path in [
        "/api/v1/auth/oauth/config",
        "/api/v1/auth/oauth/google",
        "/api/v1/auth/oauth/google/callback",
    ] {
        let req = Request::get(path).body(Body::empty()).unwrap();
        let (status, _) = common::send(common::test_app(), req).await;
        assert_ne!(status, StatusCode::UNAUTHORIZED, "{path}");
    }
}

#[tokio::test]
async fn connecting_an_account_says_that_it_is_not_implemented() {
    let token = common::test_token("admin");
    for (method, path, body) in [
        ("GET", "/api/v1/auth/oauth/google", None),
        (
            "GET",
            "/api/v1/auth/oauth/google/callback?code=c&state=s",
            None,
        ),
        (
            "POST",
            "/api/v1/auth/oauth/claim",
            Some(r#"{"connectionToken":"t"}"#),
        ),
        ("POST", "/api/v1/auth/oauth/tokens/abc/refresh", None),
    ] {
        let req = common::authed_request(method, path, &token, body);
        let (status, answer) = common::send(common::test_app(), req).await;
        assert_eq!(status, StatusCode::NOT_IMPLEMENTED, "{method} {path}");
        let error = json(&answer)["error"].as_str().unwrap().to_string();
        assert!(error.contains("not implemented"), "{error}");
    }
    // No provider can be connected, so none is offered.
    for (method, path) in [
        ("GET", "/api/v1/auth/oauth/config"),
        ("POST", "/api/v1/auth/oauth/reload"),
    ] {
        let req = common::authed_request(method, path, &token, None);
        let (status, answer) = common::send(common::test_app(), req).await;
        assert_eq!(status, StatusCode::OK, "{method} {path}");
        assert_eq!(json(&answer), serde_json::json!({ "providers": [] }));
    }
}

/// The admin password and the identity provider are part of the environment,
/// and nothing validates SAML. No request can pretend otherwise.
#[tokio::test]
async fn what_the_environment_decides_cannot_be_changed_by_a_request() {
    let token = common::test_token("admin");
    let provider = r#"{"name":"Okta","type":"saml"}"#;
    for (method, path, body, names) in [
        (
            "POST",
            "/api/v1/auth/reset-password",
            Some(r#"{"currentPassword":"old password","newPassword":"new password"}"#),
            "SECUREYEOMAN_ADMIN_PASSWORD_HASH",
        ),
        (
            "POST",
            "/api/v1/auth/sso/providers",
            Some(provider),
            "OIDC_",
        ),
        (
            "PUT",
            "/api/v1/auth/sso/providers/okta",
            Some(provider),
            "OIDC_",
        ),
        ("DELETE", "/api/v1/auth/sso/providers/okta", None, "OIDC_"),
        (
            "GET",
            "/api/v1/auth/sso/callback/okta",
            None,
            "/api/v1/auth/sso/exchange",
        ),
        (
            "GET",
            "/api/v1/auth/sso/saml/okta/metadata",
            None,
            "OpenID Connect",
        ),
        (
            "POST",
            "/api/v1/auth/sso/saml/okta/acs",
            Some("{}"),
            "OpenID Connect",
        ),
    ] {
        let req = common::authed_request(method, path, &token, body);
        let (status, answer) = common::send(common::test_app(), req).await;
        assert_eq!(status, StatusCode::NOT_IMPLEMENTED, "{method} {path}");
        let message = json(&answer)["message"].as_str().unwrap().to_string();
        assert!(message.contains(names), "{method} {path}: {message}");
    }
    let (status, body) = common::send(
        common::test_app(),
        common::authed_get("/api/v1/auth/sso/providers", &token),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        json(&body),
        serde_json::json!({ "providers": [], "total": 0 })
    );
}

// ── Self-service routes ──────────────────────────────────────────────────

#[tokio::test]
async fn every_role_can_read_its_own_identity_and_log_out() {
    for role in ["viewer", "operator", "auditor", "service", "admin"] {
        let token = common::test_token_for("u-1", role);
        let (status, body) = common::send(
            common::test_app(),
            common::authed_get("/api/v1/auth/me", &token),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{role} GET /me");
        assert_eq!(json(&body)["role"], role);

        let (status, _) = common::send(
            common::test_app(),
            common::authed_post("/api/v1/auth/logout", &token, "{}"),
        )
        .await;
        assert_eq!(status, StatusCode::NO_CONTENT, "{role} POST /logout");
    }
}

#[tokio::test]
async fn self_service_exemption_does_not_open_other_auth_routes() {
    let token = common::test_token("viewer");
    for path in [
        "/api/v1/auth/api-keys",
        "/api/v1/auth/users",
        "/api/v1/auth/oauth/tokens",
    ] {
        let (status, _) = common::send(common::test_app(), common::authed_get(path, &token)).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{path}");
    }
}

// ── Refresh ──────────────────────────────────────────────────────────────

#[tokio::test]
async fn refresh_works_without_an_access_token_and_rotates() {
    let app = build_router(common::test_state());
    let refresh = common::test_refresh_token_for("u-1", "operator");

    // The dashboard sends camelCase and no Authorization header (its access
    // token has usually expired by now).
    let body = format!(r#"{{"refreshToken":"{refresh}"}}"#);
    let (status, resp) = common::send(app.clone(), post_json("/api/v1/auth/refresh", &body)).await;
    assert_eq!(status, StatusCode::OK);
    let resp = json(&resp);
    let access = resp["accessToken"].as_str().unwrap().to_string();
    let rotated = resp["refreshToken"].as_str().unwrap().to_string();
    assert_ne!(rotated, refresh);
    assert_eq!(resp["expiresIn"], 900);

    // The new access token works, and the rotated refresh token is redeemable.
    let (status, me) =
        common::send(app.clone(), common::authed_get("/api/v1/auth/me", &access)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json(&me)["userId"], "u-1");
    let body = format!(r#"{{"refresh_token":"{rotated}"}}"#); // snake_case alias
    let (status, _) = common::send(app, post_json("/api/v1/auth/refresh", &body)).await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn a_refresh_token_is_single_use() {
    let app = build_router(common::test_state());
    let body = format!(
        r#"{{"refreshToken":"{}"}}"#,
        common::test_refresh_token_for("u-1", "operator")
    );
    let (first, _) = common::send(app.clone(), post_json("/api/v1/auth/refresh", &body)).await;
    assert_eq!(first, StatusCode::OK);
    let (replay, _) = common::send(app, post_json("/api/v1/auth/refresh", &body)).await;
    assert_eq!(replay, StatusCode::UNAUTHORIZED);
}

/// The `exp - iat` of a token, in seconds.
fn lifetime(token: &serde_json::Value) -> u64 {
    use base64::Engine;
    let payload = token.as_str().unwrap().split('.').nth(1).unwrap();
    let claims = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload)
        .unwrap();
    let claims = json(&claims);
    claims["exp"].as_u64().unwrap() - claims["iat"].as_u64().unwrap()
}

#[tokio::test]
async fn a_remembered_session_stays_remembered_when_it_is_refreshed() {
    const DAY: u64 = 86_400;
    let app = common::test_app();
    let mut remembered = common::test_refresh_token_lasting("admin", 30 * DAY);
    let mut plain = common::test_refresh_token_for("u-1", "admin");
    for _ in 0..2 {
        let refresh = async |token: &str| {
            let body = format!(r#"{{"refreshToken":"{token}"}}"#);
            let (status, body) =
                common::send(app.clone(), post_json("/api/v1/auth/refresh", &body)).await;
            assert_eq!(status, StatusCode::OK);
            json(&body)
        };
        let next = refresh(&remembered).await;
        assert_eq!(lifetime(&next["refreshToken"]), 30 * DAY);
        assert_eq!(lifetime(&next["accessToken"]), 3600);
        assert_eq!(next["expiresIn"], 3600);
        remembered = next["refreshToken"].as_str().unwrap().to_string();

        let next = refresh(&plain).await;
        assert_eq!(lifetime(&next["refreshToken"]), 7 * DAY);
        assert_eq!(next["expiresIn"], 900);
        plain = next["refreshToken"].as_str().unwrap().to_string();
    }
}

/// With a database configured but absent, a token may have been revoked.
#[tokio::test]
async fn no_token_is_trusted_while_the_configured_database_is_missing() {
    let config = sy_core::types::CoreConfig {
        database_url: Some("postgres://nowhere/sy".into()),
        ..Default::default()
    };
    let app = build_router(
        sy_core::state::AppState::new(config)
            .with_allow_remote_access(true)
            .with_jwt_secret(common::TEST_JWT_SECRET),
    );
    let me = common::authed_get("/api/v1/auth/me", &common::test_token("admin"));
    let (status, _) = common::send(app.clone(), me).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    let refresh = common::test_refresh_token_for("u-1", "admin");
    let body = format!(r#"{{"refreshToken":"{refresh}"}}"#);
    let (status, body) = common::send(app, post_json("/api/v1/auth/refresh", &body)).await;
    // Not a 401: the client would take that for the end of the session.
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert!(json(&body).get("accessToken").is_none());
}

/// "All actions are audited" cannot be promised without an audit log.
#[tokio::test]
async fn there_is_no_break_glass_token_without_an_audit_log() {
    let (status, body) = common::send(
        common::test_app(),
        // Without credentials: nobody can sign in when this is needed.
        post_json("/api/v1/auth/break-glass", r#"{"recoveryKey":"k"}"#),
    )
    .await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert!(json(&body).get("token").is_none());
}

#[tokio::test]
async fn an_access_token_cannot_be_used_to_refresh() {
    let body = format!(r#"{{"refreshToken":"{}"}}"#, common::test_token("admin"));
    let (status, _) =
        common::send(common::test_app(), post_json("/api/v1/auth/refresh", &body)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

// ── Logout ───────────────────────────────────────────────────────────────

#[tokio::test]
async fn logout_revokes_the_access_token_and_the_handed_over_refresh_token() {
    let app = build_router(common::test_state());
    let access = common::test_token_for("u-1", "viewer");
    let refresh = common::test_refresh_token_for("u-1", "viewer");

    let body = format!(r#"{{"refreshToken":"{refresh}"}}"#);
    let (status, _) = common::send(
        app.clone(),
        common::authed_post("/api/v1/auth/logout", &access, &body),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    let (status, _) =
        common::send(app.clone(), common::authed_get("/api/v1/auth/me", &access)).await;
    assert_eq!(
        status,
        StatusCode::UNAUTHORIZED,
        "access token still valid after logout"
    );
    let (status, _) = common::send(app, post_json("/api/v1/auth/refresh", &body)).await;
    assert_eq!(
        status,
        StatusCode::UNAUTHORIZED,
        "refresh token still valid after logout"
    );
}

#[tokio::test]
async fn logout_cannot_revoke_someone_elses_refresh_token() {
    let app = build_router(common::test_state());
    let mallory = common::test_token_for("mallory", "viewer");
    let alices_refresh = common::test_refresh_token_for("alice", "operator");

    let body = format!(r#"{{"refreshToken":"{alices_refresh}"}}"#);
    let (status, _) = common::send(
        app.clone(),
        common::authed_post("/api/v1/auth/logout", &mallory, &body),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = common::send(app, post_json("/api/v1/auth/refresh", &body)).await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn logout_tolerates_a_missing_or_malformed_body() {
    let token = common::test_token("viewer");
    let req = Request::post("/api/v1/auth/logout")
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/json")
        .body(Body::empty())
        .unwrap();
    let (status, _) = common::send(common::test_app(), req).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
}

#[tokio::test]
async fn a_token_is_refused_while_its_revocation_status_is_unknown() {
    // A database that can never be reached: every revocation lookup errors.
    // The cache only knows this instance's revocations, so the token must be
    // refused rather than waved through.
    let pool = sqlx::postgres::PgPoolOptions::new()
        .acquire_timeout(std::time::Duration::from_millis(500))
        .connect_lazy("postgres://nobody:nothing@127.0.0.1:1/none")
        .unwrap();
    let app = build_router(common::test_state().with_db(pool));
    let token = common::test_token("admin");
    let (status, _) =
        common::send(app.clone(), common::authed_get("/api/v1/auth/me", &token)).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    let service = common::test_token_for("mcp-service", "service");
    let (status, _) = common::send(
        app,
        common::authed_post(
            "/api/v1/auth/verify",
            &service,
            &format!(r#"{{"token":"{token}"}}"#),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
}

// ── Token verification (used by the MCP service) ─────────────────────────

async fn verify(app: axum::Router, caller: &str, body: &str) -> (StatusCode, serde_json::Value) {
    let (status, bytes) = common::send(
        app,
        common::authed_post("/api/v1/auth/verify", caller, body),
    )
    .await;
    (status, json(&bytes))
}

#[tokio::test]
async fn verify_accepts_only_live_access_tokens() {
    let app = build_router(common::test_state());
    let service = common::test_token_for("mcp-service", "service");

    let access = common::test_token_for("u-1", "viewer");
    let (status, out) = verify(app.clone(), &service, &format!(r#"{{"token":"{access}"}}"#)).await;
    assert_eq!(status, StatusCode::OK, "{out}");
    assert_eq!(out["valid"], true);
    assert_eq!(out["userId"], "u-1");

    // A refresh token is not a credential for API calls.
    let refresh = common::test_refresh_token_for("u-1", "viewer");
    let (status, out) = verify(
        app.clone(),
        &service,
        &format!(r#"{{"token":"{refresh}"}}"#),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{out}");
    assert_eq!(out["valid"], false);

    // Nor is a logged-out access token.
    let (status, _) = common::send(
        app.clone(),
        common::authed_post("/api/v1/auth/logout", &access, "{}"),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, out) = verify(app, &service, &format!(r#"{{"token":"{access}"}}"#)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{out}");
    assert_eq!(out["valid"], false);
}

#[tokio::test]
async fn verify_accepts_an_api_key_too() {
    const KEY: &str = "mcp-key-0123456789abcdef0123456789abcdef";
    let app = build_router(common::test_state().with_mcp_api_key(KEY));
    let admin = common::test_token("admin");
    let ask = |key: &str| format!(r#"{{"token":"{key}","resource":"mcp","action":"execute"}}"#);
    let (status, out) = verify(app.clone(), &admin, &ask(KEY)).await;
    assert_eq!(status, StatusCode::OK, "{out}");
    assert_eq!(out["valid"], true);
    assert_eq!(out["userId"], "mcp-service");
    assert_eq!(out["role"], "service");
    assert_eq!(out["tokenType"], "api_key");
    assert_eq!(out["authorized"], true);
    let (status, out) = verify(app, &admin, &ask("sck_unknown")).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(out["valid"], false);
}

#[tokio::test]
async fn verify_answers_whether_the_principal_holds_a_permission() {
    let app = build_router(common::test_state());
    let service = common::test_token_for("mcp-service", "service");
    let ask = |token: &str| format!(r#"{{"token":"{token}","resource":"mcp","action":"execute"}}"#);

    for (role, want) in [
        ("admin", true),
        ("operator", true),
        ("service", true),
        ("viewer", false),
        ("auditor", false),
    ] {
        let token = common::test_token_for("u-1", role);
        let (status, out) = verify(app.clone(), &service, &ask(&token)).await;
        assert_eq!(status, StatusCode::OK, "{role}: {out}");
        assert_eq!(out["authorized"], want, "{role}");
    }
    // A scope narrower than the role narrows the answer too.
    let scoped = common::test_token_scoped("operator", &["brain:read"]);
    let (_, out) = verify(app.clone(), &service, &ask(&scoped)).await;
    assert_eq!(out["authorized"], false);
    // Without a resource and action there is no decision to report.
    let token = common::test_token("operator");
    let (_, out) = verify(app, &service, &format!(r#"{{"token":"{token}"}}"#)).await;
    assert!(out.get("authorized").is_none(), "{out}");
}

// ── API keys ─────────────────────────────────────────────────────────────

#[tokio::test]
async fn a_scoped_token_cannot_be_traded_for_more() {
    let scoped = common::test_token_scoped("admin", &["auth:read,write"]);
    let federation = "/api/v1/auth/federation/token";
    for (path, body, want) in [
        // A key would carry the role without the scope.
        (
            "/api/v1/auth/api-keys",
            r#"{"name":"ci","role":"admin"}"#,
            StatusCode::FORBIDDEN,
        ),
        (
            "/api/v1/auth/roles",
            r#"{"name":"r","permissions":[]}"#,
            StatusCode::FORBIDDEN,
        ),
        (
            federation,
            r#"{"instanceId":"i","scopes":["*:*"]}"#,
            StatusCode::FORBIDDEN,
        ),
        (
            federation,
            r#"{"instanceId":"i","scopes":["auth:read,delete"]}"#,
            StatusCode::FORBIDDEN,
        ),
        (
            federation,
            r#"{"instanceId":"i","scopes":["auth:read"]}"#,
            StatusCode::OK,
        ),
    ] {
        let (status, _) =
            common::send(common::test_app(), common::authed_post(path, &scoped, body)).await;
        assert_eq!(status, want, "{path} {body}");
    }
    // The recovery key opens a session without a scope.
    let scoped = common::test_token_scoped("admin", &["admin:read,write"]);
    let rotate = "/api/v1/admin/break-glass/rotate";
    let (status, _) = common::send(
        common::test_app(),
        common::authed_post(rotate, &scoped, "{}"),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    // Who has no scope chooses one freely.
    let (status, _) = common::send(
        common::test_app(),
        common::authed_post(
            federation,
            &common::test_token("admin"),
            r#"{"instanceId":"i","scopes":["federation:read,write"]}"#,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn api_key_creation_validates_before_touching_storage() {
    let admin = common::test_token("admin");
    let cases = [
        (r#"{"name":"ci","role":"superuser"}"#, StatusCode::FORBIDDEN),
        (r#"{"name":"  ","role":"viewer"}"#, StatusCode::BAD_REQUEST),
        (
            r#"{"name":"ci","role":"viewer","expiresInDays":-1}"#,
            StatusCode::BAD_REQUEST,
        ),
        // Valid request: reaches storage, which this test app does not have.
        (
            r#"{"name":"ci","role":"viewer","expiresInDays":30}"#,
            StatusCode::SERVICE_UNAVAILABLE,
        ),
    ];
    for (body, want) in cases {
        let (status, _) = common::send(
            common::test_app(),
            common::authed_post("/api/v1/auth/api-keys", &admin, body),
        )
        .await;
        assert_eq!(status, want, "{body}");
    }
}
