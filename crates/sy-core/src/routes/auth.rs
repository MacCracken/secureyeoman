//! Auth routes — login, refresh, logout, token management, OAuth, SSO, WebAuthn;
//! roles and break-glass access in modules of their own.

mod break_glass;
mod roles;

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde::Deserialize;

use super::respond::{
    bad_request, db_unavailable, error, internal_error, not_found, not_implemented,
};
use crate::auth::jwt::{JwtConfig, issue_access_token, issue_refresh_token, validate_token};
use crate::auth::middleware::{AuthContext, AuthMethod};
use crate::auth::permissions::{canonical_role, is_builtin_role};
use crate::auth::principal::{self, Refusal};
use crate::db::audit::NewAuditEntry;
use crate::db::auth;
use crate::state::AppState;
use webauthn_rs::prelude::{Passkey, PublicKeyCredential, RegisterPublicKeyCredential};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/auth/login", post(login))
        .route("/api/v1/auth/refresh", post(refresh))
        .route("/api/v1/auth/logout", post(logout))
        .route("/api/v1/auth/me", get(me))
        .route("/api/v1/auth/verify", post(verify))
        .route("/api/v1/auth/reset-password", post(reset_password))
        // API keys
        .route("/api/v1/auth/api-keys", get(list_api_keys))
        .route("/api/v1/auth/api-keys", post(create_api_key))
        .route("/api/v1/auth/api-keys/{id}", delete(revoke_api_key))
        .route("/api/v1/auth/api-keys/{id}/usage", get(get_api_key_usage))
        .route(
            "/api/v1/auth/api-keys/usage/summary",
            get(get_usage_summary),
        )
        // Federation auth
        .route("/api/v1/auth/federation/token", post(federation_token))
        .route("/api/v1/auth/federation/verify", post(federation_verify))
        // OAuth
        .route("/api/v1/auth/oauth/config", get(oauth_config))
        .route("/api/v1/auth/oauth/claim", post(oauth_not_implemented))
        .route("/api/v1/auth/oauth/disconnect", post(oauth_disconnect))
        // Nothing to reload: the answer is always the current configuration.
        .route("/api/v1/auth/oauth/reload", post(oauth_config))
        .route("/api/v1/auth/oauth/tokens", get(list_oauth_tokens))
        .route("/api/v1/auth/oauth/tokens/{id}", get(get_oauth_token))
        .route("/api/v1/auth/oauth/tokens/{id}", delete(delete_oauth_token))
        .route(
            "/api/v1/auth/oauth/tokens/{id}/refresh",
            post(oauth_not_implemented),
        )
        .route(
            "/api/v1/auth/oauth/{provider}/callback",
            get(oauth_not_implemented),
        )
        .route("/api/v1/auth/oauth/{provider}", get(oauth_not_implemented))
        // SSO
        .route(
            "/api/v1/auth/sso/providers",
            get(list_sso_providers).post(sso_provider_not_stored),
        )
        .route(
            "/api/v1/auth/sso/providers/{id}",
            get(get_sso_provider)
                .put(sso_provider_not_stored)
                .delete(sso_provider_not_stored),
        )
        .route("/api/v1/auth/sso/authorize/{id}", get(sso_authorize))
        .route(
            "/api/v1/auth/sso/callback/{id}",
            get(sso_callback_not_implemented),
        )
        .route("/api/v1/auth/sso/exchange", post(sso_exchange))
        .route(
            "/api/v1/auth/sso/saml/{id}/metadata",
            get(saml_not_implemented),
        )
        .route("/api/v1/auth/sso/saml/{id}/acs", post(saml_not_implemented))
        // WebAuthn
        .route(
            "/api/v1/auth/webauthn/register/options",
            post(webauthn_register_options),
        )
        .route(
            "/api/v1/auth/webauthn/register/verify",
            post(webauthn_register_verify),
        )
        .route(
            "/api/v1/auth/webauthn/authenticate/options",
            post(webauthn_authenticate_options),
        )
        .route(
            "/api/v1/auth/webauthn/authenticate/verify",
            post(webauthn_authenticate_verify),
        )
        .route(
            "/api/v1/auth/webauthn/credentials",
            get(list_webauthn_credentials),
        )
        .route(
            "/api/v1/auth/webauthn/credentials/{id}",
            delete(delete_webauthn_credential),
        )
        // Settings
        .route("/api/v1/auth/settings", get(get_auth_settings))
        .merge(roles::router())
        .merge(break_glass::router())
}

// ── Core auth handlers ───────────────────────────────────────────────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LoginRequest {
    password: String,
    #[serde(default, alias = "remember_me")]
    remember_me: bool,
}

/// "Remember me" keeps access tokens short-lived (1 h) and extends only the
/// refresh token (30 days) — the TS gateway's policy.
const REMEMBER_ME_ACCESS_SECS: u64 = 3600;
const REMEMBER_ME_REFRESH_SECS: u64 = 30 * 86_400;

/// The token lifetimes of a session.
fn session_config(state: &AppState, remember_me: bool) -> JwtConfig {
    let mut config = state.jwt_config().clone();
    if remember_me {
        config.access_token_expiry_secs = REMEMBER_ME_ACCESS_SECS;
        config.refresh_token_expiry_secs = REMEMBER_ME_REFRESH_SECS;
    }
    config
}

/// Whether any admin credential is configured (an Argon2 hash, or a plaintext
/// password as a discouraged fallback).
fn admin_password_configured() -> bool {
    std::env::var("SECUREYEOMAN_ADMIN_PASSWORD_HASH").is_ok_and(|h| !h.trim().is_empty())
        || std::env::var("SECUREYEOMAN_ADMIN_PASSWORD").is_ok_and(|p| !p.is_empty())
}

/// Verify a submitted admin password. Prefers an Argon2 PHC hash in
/// `SECUREYEOMAN_ADMIN_PASSWORD_HASH` (no plaintext at rest); otherwise falls back
/// to a constant-time comparison against the plaintext `SECUREYEOMAN_ADMIN_PASSWORD`.
fn verify_admin_password(submitted: &str) -> bool {
    if let Ok(hash) = std::env::var("SECUREYEOMAN_ADMIN_PASSWORD_HASH") {
        let hash = hash.trim();
        if !hash.is_empty() {
            return matches_argon2_hash(submitted, hash);
        }
    }
    match std::env::var("SECUREYEOMAN_ADMIN_PASSWORD") {
        Ok(pw) if !pw.is_empty() => {
            crate::crypto::secure_compare(submitted.as_bytes(), pw.as_bytes())
        }
        _ => false,
    }
}

/// Whether `submitted` matches an Argon2 PHC hash (`$argon2id$v=19$…`). The
/// variant and costs come from the hash; anything unparsable matches nothing.
fn matches_argon2_hash(submitted: &str, phc: &str) -> bool {
    use argon2::{Argon2, PasswordHash, PasswordVerifier};
    PasswordHash::new(phc).is_ok_and(|hash| {
        Argon2::default()
            .verify_password(submitted.as_bytes(), &hash)
            .is_ok()
    })
}

async fn login(
    State(state): State<AppState>,
    // Absent when the router is driven without `ConnectInfo` (tests).
    peer: Option<axum::Extension<axum::extract::ConnectInfo<std::net::SocketAddr>>>,
    headers: axum::http::HeaderMap,
    Json(body): Json<LoginRequest>,
) -> impl IntoResponse {
    let ip = crate::middleware::client_ip::client_ip_from(
        peer.map(|axum::Extension(axum::extract::ConnectInfo(p))| p),
        &headers,
        state.trusted_proxies(),
    );
    if body.password.len() < 8 {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({"error": "Password must be at least 8 characters"})),
        )
            .into_response();
    }

    // Verify against the configured admin credential (Argon2 hash preferred).
    if !admin_password_configured() {
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({"error": "No admin password configured"})),
        )
            .into_response();
    }

    if !verify_admin_password(&body.password) {
        state.audit_event(
            NewAuditEntry::new("auth_failure", "warn", "Invalid admin password")
                .metadata(serde_json::json!({ "ip": ip })),
        );
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({"error": "Invalid credentials"})),
        )
            .into_response();
    }

    let jwt_config = &session_config(&state, body.remember_me);
    let permissions = vec!["*:*".to_string()];

    let access_token = match issue_access_token(jwt_config, "admin", "admin", &permissions) {
        Ok(t) => t,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({"error": format!("Token generation failed: {e}")})),
            )
                .into_response();
        }
    };

    let refresh_token = match issue_refresh_token(jwt_config, "admin", "admin") {
        Ok(t) => t,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({"error": format!("Token generation failed: {e}")})),
            )
                .into_response();
        }
    };

    let expires_in = jwt_config.access_token_expiry_secs;

    state.audit_event(
        NewAuditEntry::new("auth_success", "info", "Admin login")
            .user("admin")
            .metadata(serde_json::json!({ "ip": ip, "rememberMe": body.remember_me })),
    );

    Json(serde_json::json!({
        "accessToken": access_token,
        "refreshToken": refresh_token,
        "expiresIn": expires_in,
        "tokenType": "Bearer",
    }))
    .into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RefreshRequest {
    #[serde(alias = "refresh_token")]
    refresh_token: String,
}

fn refusal_response(refusal: Refusal) -> Response {
    error(refusal.status(), refusal.message())
}

/// Exchange a refresh token for a new access + refresh token pair. Refresh
/// tokens are single-use: the presented one is revoked as it is redeemed, so a
/// stolen-and-replayed or logged-out refresh token is refused.
async fn refresh(
    State(state): State<AppState>,
    Json(body): Json<RefreshRequest>,
) -> impl IntoResponse {
    let jwt_config = state.jwt_config();
    let claims = match validate_token(jwt_config, &body.refresh_token) {
        Ok(c) if c.token_type == "refresh" => c,
        _ => {
            return (
                StatusCode::UNAUTHORIZED,
                Json(serde_json::json!({"error": "Invalid refresh token"})),
            )
                .into_response();
        }
    };

    // Checked before the token is used up, so a database fault costs nobody
    // their session. The new tokens carry the role signed in with: one that is
    // assigned applies on top, for as long as it is assigned.
    if let Err(refusal) = principal::resolve(&state, &claims.sub, &claims.role).await {
        return refusal_response(refusal);
    }

    let expires_at_ms = (claims.exp as i64).saturating_mul(1000);
    match state
        .consume_token(&claims.jti, &claims.sub, expires_at_ms)
        .await
    {
        Ok(true) => {}
        Ok(false) => return error(StatusCode::UNAUTHORIZED, "Refresh token has been revoked"),
        // Not a 401, which tells the client that the session is over: the
        // token is still good once the database is back.
        Err(_) => {
            return error(
                StatusCode::SERVICE_UNAVAILABLE,
                "The session could not be refreshed: the database is unavailable. Try again shortly",
            );
        }
    }

    // A "remember me" session stays one: its refresh token is the one that
    // was issued for longer than usual.
    let lifetime = claims.exp.saturating_sub(claims.iat);
    let remember_me = lifetime > jwt_config.refresh_token_expiry_secs;
    let jwt_config = &session_config(&state, remember_me);

    let token_error = |e: String| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": format!("Token generation failed: {e}")})),
        )
            .into_response()
    };
    let access_token =
        match issue_access_token(jwt_config, &claims.sub, &claims.role, &claims.permissions) {
            Ok(t) => t,
            Err(e) => return token_error(e),
        };
    let refresh_token = match issue_refresh_token(jwt_config, &claims.sub, &claims.role) {
        Ok(t) => t,
        Err(e) => return token_error(e),
    };

    Json(serde_json::json!({
        "accessToken": access_token,
        "refreshToken": refresh_token,
        "expiresIn": jwt_config.access_token_expiry_secs,
        "tokenType": "Bearer",
    }))
    .into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LogoutRequest {
    #[serde(default, alias = "refresh_token")]
    refresh_token: Option<String>,
}

/// End the caller's session: revoke the presenting access token and, when the
/// client hands it over, the session's refresh token (which would otherwise
/// keep minting access tokens until it expires).
async fn logout(
    State(state): State<AppState>,
    auth: Option<axum::Extension<AuthContext>>,
    // Lenient: a missing or malformed body must never block a logout.
    body: Result<Json<LogoutRequest>, axum::extract::rejection::JsonRejection>,
) -> impl IntoResponse {
    let Some(axum::Extension(ctx)) = auth else {
        return StatusCode::NO_CONTENT.into_response();
    };
    let mut persisted = true;
    if let (Some(jti), Some(exp)) = (&ctx.jti, ctx.exp) {
        let expires_at_ms = (exp as i64).saturating_mul(1000);
        persisted &= state.revoke_token(jti, &ctx.user_id, expires_at_ms).await;
    }
    let refresh = body.ok().and_then(|Json(b)| b.refresh_token);
    if let Some(refresh) = refresh
        && let Ok(claims) = validate_token(state.jwt_config(), &refresh)
        // Only the caller's own refresh token can be revoked this way.
        && claims.token_type == "refresh"
        && claims.sub == ctx.user_id
    {
        let expires_at_ms = (claims.exp as i64).saturating_mul(1000);
        persisted &= state
            .revoke_token(&claims.jti, &claims.sub, expires_at_ms)
            .await;
    }
    state.audit_event(NewAuditEntry::new("auth_success", "info", "User logout").user(&ctx.user_id));
    if !persisted {
        // The tokens are dead on this instance; say so rather than report a
        // logout that other instances (or this one, after a restart) ignore.
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({
                "error": "Logout was recorded on this server only: the revocation could not be saved",
            })),
        )
            .into_response();
    }
    StatusCode::NO_CONTENT.into_response()
}

async fn me(axum::Extension(auth): axum::Extension<AuthContext>) -> impl IntoResponse {
    Json(serde_json::json!({
        "userId": auth.user_id,
        "role": auth.role,
        "permissions": auth.permissions,
        "authMethod": format!("{:?}", auth.auth_method),
    }))
}

// ── Verify ───────────────────────────────────────────────────────────────

#[derive(Deserialize)]
struct VerifyRequest {
    token: String,
    /// Optionally ask whether the token's principal holds `resource:action`
    /// under the same two checks as the REST RBAC (role, then token scope);
    /// the answer comes back as `authorized`.
    #[serde(default)]
    resource: Option<String>,
    #[serde(default)]
    action: Option<String>,
}

fn invalid_token(refusal: Refusal) -> Response {
    (
        refusal.status(),
        Json(serde_json::json!({"valid": false, "error": refusal.message()})),
    )
        .into_response()
}

/// POST /api/v1/auth/verify — check a token as the auth middleware does, and
/// say who it stands for. Refresh tokens and logged-out tokens are refused, as
/// the TS `AuthService.validateToken` did. An API key is accepted too, since an
/// MCP client may sign in with either.
async fn verify(State(state): State<AppState>, Json(body): Json<VerifyRequest>) -> Response {
    let (auth, token_type, iat) = match principal::authenticate(&state, &body.token).await {
        Ok((claims, principal)) => {
            let iat = claims.iat;
            (
                AuthContext::of_token(claims, principal),
                "access",
                Some(iat),
            )
        }
        Err(refusal @ Refusal::Invalid(_)) => match state.validate_api_key(&body.token).await {
            Ok(auth) => (auth, "api_key", None),
            Err(Refusal::Invalid(_)) => return invalid_token(refusal),
            Err(of_key) => return invalid_token(of_key),
        },
        Err(refusal) => return invalid_token(refusal),
    };
    let mut out = serde_json::json!({
        "valid": true,
        "sub": auth.user_id,
        "userId": auth.user_id,
        "role": auth.role,
        "permissions": auth.permissions,
        "tokenType": token_type,
        "exp": auth.exp,
        "iat": iat,
        "jti": auth.jti,
    });
    if let (Some(resource), Some(action)) = (&body.resource, &body.action) {
        out["authorized"] = auth.can(resource, action).into();
    }
    Json(out).into_response()
}

/// POST /api/v1/auth/reset-password — the password is part of the server's
/// environment, which a request cannot change for good.
async fn reset_password() -> Response {
    not_implemented(
        "The admin password cannot be changed over the API. Set SECUREYEOMAN_ADMIN_PASSWORD_HASH \
         (or SECUREYEOMAN_ADMIN_PASSWORD) in the server environment and restart the server.",
    )
}

// ── API key handlers ─────────────────────────────────────────────────────

/// Raw API keys are `sck_` + 32 random bytes (base64url); only the SHA-256 hash
/// is stored, and the raw key is returned exactly once, at creation.
const API_KEY_PREFIX: &str = "sck_";

/// Milliseconds since the epoch → ISO-8601 (`2026-01-01T00:00:00.000Z`), the
/// shape the dashboard and the TS gateway used for key timestamps.
fn iso_ms(ms: i64) -> Option<String> {
    chrono::DateTime::from_timestamp_millis(ms)
        .map(|d| d.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
}

/// Public view of a key — never includes the hash.
fn api_key_json(row: &auth::ApiKeyRow) -> serde_json::Value {
    serde_json::json!({
        "id": row.id,
        "name": row.name,
        "prefix": row.key_prefix,
        "role": row.role,
        "createdAt": iso_ms(row.created_at),
        "expiresAt": row.expires_at.and_then(iso_ms),
        "lastUsedAt": row.last_used_at.and_then(iso_ms),
    })
}

/// Whether the caller may mint a key carrying `role`: a key can never hold
/// more than its creator (admin may issue any role; everyone else only their
/// own). Keys have no scope, so a caller limited by one cannot mint any.
fn may_issue_key_role(caller: &AuthContext, role: &str) -> bool {
    caller.is_unlimited_admin() || (caller.role == role && caller.in_scope("*", "*"))
}

/// Whether there is such a role, built in or stored.
async fn role_exists(state: &AppState, role: &str) -> Result<bool, Response> {
    if is_builtin_role(role) {
        return Ok(true);
    }
    // Without a database there are no stored roles.
    let Some(pool) = state.db() else {
        return Ok(false);
    };
    let role = auth::get_role(pool, role).await.map_err(internal_error)?;
    Ok(role.is_some())
}

async fn list_api_keys(State(state): State<AppState>) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    match auth::list_api_keys(pool, "default").await {
        Ok(rows) => {
            let keys: Vec<_> = rows.iter().map(api_key_json).collect();
            Json(serde_json::json!({ "keys": keys })).into_response()
        }
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": e.to_string()})),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateApiKeyRequest {
    name: String,
    role: String,
    #[serde(default)]
    expires_in_days: Option<f64>,
}

async fn create_api_key(
    State(state): State<AppState>,
    axum::Extension(auth_ctx): axum::Extension<AuthContext>,
    Json(body): Json<CreateApiKeyRequest>,
) -> impl IntoResponse {
    let name = body.name.trim();
    if name.is_empty() || name.len() > 200 {
        return bad_request("name must be 1-200 characters");
    }
    let role = canonical_role(&body.role);
    let known = match role_exists(&state, &role).await {
        Ok(known) => known,
        Err(response) => return response,
    };
    if !known || !may_issue_key_role(&auth_ctx, &role) {
        return (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({
                "error": format!("Cannot create API key with role '{}': unknown role or exceeds your permission level", body.role),
            })),
        )
            .into_response();
    }
    let expires_at = match body.expires_in_days {
        None => None,
        Some(d) if d.is_finite() && d > 0.0 && d <= 3650.0 => {
            Some(now_ms() + (d * 86_400_000.0) as i64)
        }
        Some(_) => return bad_request("expiresInDays must be between 0 and 3650"),
    };
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };

    let raw_key = format!(
        "{API_KEY_PREFIX}{}",
        b64url(&crate::crypto::random_bytes(32))
    );
    let key_hash = crate::crypto::sha256(raw_key.as_bytes());
    let id = uuid::Uuid::now_v7().to_string();
    let new_key = auth::NewApiKey {
        id: &id,
        name,
        key_hash: &key_hash,
        key_prefix: &raw_key[..8],
        role: &role,
        user_id: &auth_ctx.user_id,
        expires_at,
        tenant_id: "default",
    };
    match auth::create_api_key(pool, &new_key).await {
        Ok(row) => {
            state.audit_event(
                NewAuditEntry::new("auth_success", "info", "API key created")
                    .user(&auth_ctx.user_id)
                    .metadata(serde_json::json!({
                        "keyId": row.id, "keyPrefix": row.key_prefix, "role": row.role,
                    })),
            );
            let mut out = api_key_json(&row);
            out["key"] = serde_json::Value::String(raw_key.clone());
            out["rawKey"] = serde_json::Value::String(raw_key);
            (StatusCode::CREATED, Json(out)).into_response()
        }
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": e.to_string()})),
        )
            .into_response(),
    }
}

async fn revoke_api_key(
    State(state): State<AppState>,
    auth_ctx: Option<axum::Extension<AuthContext>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    match auth::revoke_api_key(pool, &id, "default").await {
        Ok(true) => {
            let mut entry = NewAuditEntry::new("auth_success", "info", "API key revoked")
                .metadata(serde_json::json!({ "keyId": id }));
            entry.user_id = auth_ctx.map(|axum::Extension(a)| a.user_id);
            state.audit_event(entry);
            StatusCode::NO_CONTENT.into_response()
        }
        Ok(false) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({"error": "API key not found or already revoked"})),
        )
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": e.to_string()})),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
struct UsageWindow {
    from: Option<i64>,
    to: Option<i64>,
}

async fn get_api_key_usage(
    State(state): State<AppState>,
    Path(id): Path<String>,
    axum::extract::Query(window): axum::extract::Query<UsageWindow>,
) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    match auth::get_api_key_usage(pool, &id, "default", window.from, window.to).await {
        Ok(rows) => Json(serde_json::json!({ "usage": rows })).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": e.to_string()})),
        )
            .into_response(),
    }
}

async fn get_usage_summary(State(state): State<AppState>) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    match auth::get_usage_summary(pool, "default").await {
        Ok(rows) => Json(serde_json::json!({ "summary": rows })).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": e.to_string()})),
        )
            .into_response(),
    }
}

// ── Federation Auth ──────────────────────────────────────────────────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FederationTokenRequest {
    instance_id: String,
    #[serde(default)]
    scopes: Vec<String>,
}

async fn federation_token(
    State(state): State<AppState>,
    axum::Extension(auth_ctx): axum::Extension<AuthContext>,
    Json(body): Json<FederationTokenRequest>,
) -> impl IntoResponse {
    let jwt_config = state.jwt_config();
    let permissions: Vec<String> = if body.scopes.is_empty() {
        vec!["federation:read".to_string()]
    } else {
        body.scopes
    };
    // The token may outlive what limits its caller: a scope, or the role of a
    // key whose owner has a wider one.
    let held = |scope: &String| {
        let (resource, actions) = scope.split_once(':').unwrap_or((scope, "*"));
        actions.split(',').all(|a| auth_ctx.can(resource, a))
    };
    if !permissions.iter().all(held) {
        return error(
            StatusCode::FORBIDDEN,
            "The requested scopes exceed your own permissions",
        );
    }

    let token = match issue_access_token(
        jwt_config,
        &auth_ctx.user_id,
        &auth_ctx.base_role,
        &permissions,
    ) {
        Ok(t) => t,
        Err(e) => {
            return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(
                        serde_json::json!({"error": format!("Federation token generation failed: {e}")}),
                    ),
                )
                    .into_response();
        }
    };

    Json(serde_json::json!({
        "token": token,
        "instanceId": body.instance_id,
        "expiresIn": jwt_config.access_token_expiry_secs,
        "tokenType": "Bearer",
    }))
    .into_response()
}

#[derive(Deserialize)]
struct FederationVerifyRequest {
    token: String,
    #[serde(default)]
    instance_id: Option<String>,
}

async fn federation_verify(
    State(state): State<AppState>,
    Json(body): Json<FederationVerifyRequest>,
) -> impl IntoResponse {
    match principal::authenticate(&state, &body.token).await {
        Ok((claims, principal)) => Json(serde_json::json!({
            "valid": true,
            "sub": claims.sub,
            "role": principal.role,
            "permissions": claims.permissions,
            "instanceId": body.instance_id,
            "exp": claims.exp,
        }))
        .into_response(),
        Err(refusal) => invalid_token(refusal),
    }
}

// ── OAuth handlers ───────────────────────────────────────────────────────

/// The providers an account can be connected with, which are none until the
/// authorization flow is ported. The dashboard shows a "Connect" button for
/// each provider listed here.
async fn oauth_config() -> impl IntoResponse {
    Json(serde_json::json!({ "providers": [] }))
}

/// Every step of connecting an account: starting it, the provider's callback,
/// claiming the result and refreshing a token.
async fn oauth_not_implemented() -> impl IntoResponse {
    (
        StatusCode::NOT_IMPLEMENTED,
        Json(serde_json::json!({
            "error": "Connecting an account through OAuth is not implemented in this server. \
                      Add an integration with an access token instead.",
        })),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OAuthDisconnectRequest {
    provider: String,
}

/// POST /api/v1/auth/oauth/disconnect — forget every account connected with a
/// provider: `{ message, disconnected }`, the number of accounts.
async fn oauth_disconnect(
    State(state): State<AppState>,
    auth_ctx: Option<axum::Extension<AuthContext>>,
    Json(body): Json<OAuthDisconnectRequest>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match auth::delete_provider_oauth_tokens(pool, &body.provider).await {
        Ok(0) => error(
            StatusCode::NOT_FOUND,
            "No OAuth connection found for this provider",
        ),
        Ok(disconnected) => {
            super::audit_action(
                &state,
                auth_ctx,
                "oauth_disconnected",
                &format!("OAuth provider disconnected: {}", body.provider),
                serde_json::json!({ "provider": body.provider, "accounts": disconnected }),
            );
            Json(serde_json::json!({
                "message": format!("Disconnected from {}", body.provider),
                "disconnected": disconnected,
            }))
            .into_response()
        }
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/auth/oauth/tokens — `{ tokens, total }`: the connected accounts,
/// never their tokens.
async fn list_oauth_tokens(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match auth::list_oauth_tokens(pool).await {
        Ok(rows) => {
            Json(serde_json::json!({ "tokens": rows, "total": rows.len() })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/auth/oauth/tokens/{id} — `{ token }`, as in the list.
async fn get_oauth_token(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match auth::get_oauth_token(pool, &id).await {
        Ok(Some(row)) => Json(serde_json::json!({ "token": row })).into_response(),
        Ok(None) => not_found("Token"),
        Err(e) => internal_error(e),
    }
}

/// DELETE /api/v1/auth/oauth/tokens/{id} — forget one connected account:
/// `{ message }`.
async fn delete_oauth_token(
    State(state): State<AppState>,
    auth_ctx: Option<axum::Extension<AuthContext>>,
    Path(id): Path<String>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match auth::delete_oauth_token(pool, &id).await {
        Ok(Some((provider, email))) => {
            super::audit_action(
                &state,
                auth_ctx,
                "oauth_disconnected",
                &format!("OAuth account disconnected: {provider}"),
                serde_json::json!({ "provider": provider, "email": email, "tokenId": id }),
            );
            Json(serde_json::json!({ "message": "Token revoked" })).into_response()
        }
        Ok(None) => not_found("Token"),
        Err(e) => internal_error(e),
    }
}

// ── SSO handlers ─────────────────────────────────────────────────────────

/// The id of the one identity provider there can be: the one in the
/// environment (`OIDC_*`).
const OIDC_PROVIDER_ID: &str = "oidc";

/// The configured provider as clients see it: never its client secret.
fn oidc_provider(state: &AppState) -> Option<serde_json::Value> {
    let config = state.oidc()?.config();
    Some(serde_json::json!({
        "id": OIDC_PROVIDER_ID,
        "name": "OpenID Connect",
        "type": "oidc",
        "issuerUrl": config.issuer,
        "clientId": config.client_id,
        "enabled": true,
        "autoProvision": true,
        "defaultRole": sso_default_role(),
    }))
}

/// GET /api/v1/auth/sso/providers — `{ providers, total }`: what a user can
/// sign in with.
async fn list_sso_providers(State(state): State<AppState>) -> Response {
    let providers: Vec<_> = oidc_provider(&state).into_iter().collect();
    Json(serde_json::json!({ "providers": providers, "total": providers.len() })).into_response()
}

/// GET /api/v1/auth/sso/providers/{id} — `{ provider }`.
async fn get_sso_provider(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    match oidc_provider(&state).filter(|_| id == OIDC_PROVIDER_ID) {
        Some(provider) => Json(serde_json::json!({ "provider": provider })).into_response(),
        None => not_found("Provider"),
    }
}

/// Adding, changing and removing providers. A stored one would never be used
/// for a sign-in, so none is stored.
async fn sso_provider_not_stored() -> Response {
    not_implemented(
        "This server signs users in through the one OpenID Connect provider in its environment \
         (OIDC_ISSUER_URL, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET, OIDC_REDIRECT_URI). Change it there.",
    )
}

/// The provider returns to `OIDC_REDIRECT_URI`, whose page completes the
/// sign-in at /sso/exchange.
async fn sso_callback_not_implemented() -> Response {
    not_implemented(
        "This server does not take the provider's callback itself. Send the code and state from \
         OIDC_REDIRECT_URI to POST /api/v1/auth/sso/exchange.",
    )
}

/// Nothing here can validate a SAML assertion, so no metadata invites an
/// identity provider to send one.
async fn saml_not_implemented() -> Response {
    not_implemented("SAML sign-in is not available on this server; use OpenID Connect.")
}

/// Begin an OIDC login: build the IdP authorization URL (PKCE + CSRF + nonce) and
/// persist the transient ceremony state keyed by the CSRF `state`. The browser is
/// redirected to `redirectUrl`; the IdP returns to `OIDC_REDIRECT_URI` with a code.
async fn sso_authorize(State(state): State<AppState>, Path(id): Path<String>) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    let Some(oidc) = state.oidc() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "OIDC SSO is not configured (set OIDC_* env vars)"})),
        )
            .into_response();
    };

    let auth_req = match oidc.authorize_url().await {
        Ok(a) => a,
        Err(e) => {
            tracing::warn!(error = %e, "OIDC authorize URL build failed");
            return (
                StatusCode::BAD_GATEWAY,
                Json(serde_json::json!({"error": "SSO is temporarily unavailable"})),
            )
                .into_response();
        }
    };

    // Persist the PKCE verifier + nonce server-side, keyed by the CSRF state,
    // with a short TTL. They are never exposed to the browser.
    let verifier_blob = serde_json::json!({
        "pkce": auth_req.pkce_verifier,
        "nonce": auth_req.nonce,
    })
    .to_string();
    if let Err(e) = auth::store_oauth_state(
        pool,
        &auth_req.state,
        &id,
        &id,
        &verifier_blob,
        now_ms() + 600_000, // 10 minutes
    )
    .await
    {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": e.to_string()})),
        )
            .into_response();
    }

    Json(serde_json::json!({
        "redirectUrl": auth_req.url,
        "state": auth_req.state,
        "providerId": id,
    }))
    .into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SsoExchangeRequest {
    provider_id: String,
    code: String,
    #[serde(default)]
    state: Option<String>,
}

/// Complete an OIDC login: validate the CSRF `state`, exchange the authorization
/// `code` for tokens, verify the ID token (signature/iss/aud/exp + nonce), map the
/// subject to a local identity, and mint a local session token.
async fn sso_exchange(
    State(state): State<AppState>,
    Json(body): Json<SsoExchangeRequest>,
) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    let Some(oidc) = state.oidc() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "OIDC SSO is not configured"})),
        )
            .into_response();
    };
    let Some(state_param) = body.state.filter(|s| !s.is_empty()) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({"error": "missing CSRF state"})),
        )
            .into_response();
    };

    // Single-use: fetch-and-delete the ceremony state, validating CSRF by lookup.
    let row = match auth::take_oauth_state(pool, &state_param).await {
        Ok(Some(r)) => r,
        Ok(None) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({"error": "invalid or already-used state"})),
            )
                .into_response();
        }
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({"error": e.to_string()})),
            )
                .into_response();
        }
    };
    if row.expires_at < now_ms() {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({"error": "login state expired; restart sign-in"})),
        )
            .into_response();
    }

    // Bind the consumed ceremony to the provider the client claims (defends
    // against state/provider confusion if multiple providers are ever wired).
    if row.provider != body.provider_id {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({"error": "login state does not match provider"})),
        )
            .into_response();
    }

    let blob: serde_json::Value =
        serde_json::from_str(row.code_verifier.as_deref().unwrap_or("{}")).unwrap_or_default();
    let pkce = blob["pkce"].as_str().unwrap_or_default().to_string();
    let nonce = blob["nonce"].as_str().unwrap_or_default().to_string();
    if pkce.is_empty() || nonce.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({"error": "corrupt login state"})),
        )
            .into_response();
    }

    let identity = match oidc.exchange(body.code, pkce, nonce).await {
        Ok(i) => i,
        Err(e) => {
            // Log the detail server-side; return an opaque message to the caller.
            tracing::warn!(error = %e, "OIDC code exchange / verification failed");
            return (
                StatusCode::UNAUTHORIZED,
                Json(serde_json::json!({"error": "SSO sign-in failed"})),
            )
                .into_response();
        }
    };

    // Map to a local identity keyed on (issuer, subject) — `sub` is only unique
    // per-issuer. Role is clamped to a non-admin default (see sso_default_role).
    let user_id = auth::oidc_user_id(&identity.issuer, &identity.subject);
    let role = sso_default_role();

    // The names tie the session to the user's SCIM record, now and later.
    if let Err(e) = auth::record_sso_identity(pool, &user_id, &identity.names).await {
        return internal_error(e);
    }
    if let Err(refusal) = principal::resolve(&state, &user_id, &role).await {
        state.audit_event(
            NewAuditEntry::new("auth_failure", "warn", "OIDC login refused")
                .user(&user_id)
                .metadata(serde_json::json!({ "method": "oidc", "reason": refusal.message() })),
        );
        return refusal_response(refusal);
    }

    let jwt_config = state.jwt_config();
    let access_token = match issue_access_token(jwt_config, &user_id, &role, &[]) {
        Ok(t) => t,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({"error": format!("Token generation failed: {e}")})),
            )
                .into_response();
        }
    };
    let refresh_token = match issue_refresh_token(jwt_config, &user_id, &role) {
        Ok(t) => t,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({"error": format!("Token generation failed: {e}")})),
            )
                .into_response();
        }
    };

    // Record the SSO login.
    state.audit_event(
        NewAuditEntry::new("auth_success", "info", "User logged in via OIDC")
            .user(&user_id)
            .metadata(serde_json::json!({ "method": "oidc" })),
    );

    Json(serde_json::json!({
        "accessToken": access_token,
        "refreshToken": refresh_token,
        "expiresIn": jwt_config.access_token_expiry_secs,
        "tokenType": "Bearer",
        "subject": identity.subject,
        "email": identity.email,
        "providerId": body.provider_id,
    }))
    .into_response()
}

// ── WebAuthn handlers ───────────────────────────────────────────────────

/// Stable, opaque per-user handle for WebAuthn (the value stored on the
/// authenticator). Deterministic so it is identical across ceremonies; derived
/// from the user id rather than PII.
fn stable_user_uuid(user_id: &str) -> uuid::Uuid {
    uuid::Uuid::new_v5(&uuid::Uuid::NAMESPACE_OID, user_id.as_bytes())
}

fn b64url(bytes: &[u8]) -> String {
    base64::Engine::encode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, bytes)
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

/// Resolve the role granted to SSO-authenticated users. A single env default must
/// never be able to hand `admin` to an entire IdP population, so the value is
/// clamped to a least-privilege, non-admin allow-list; anything else (including
/// `admin` or a typo) falls back to `viewer` with a warning.
fn sso_default_role() -> String {
    const ALLOWED: [&str; 4] = ["viewer", "operator", "auditor", "service"];
    match std::env::var("OIDC_DEFAULT_ROLE") {
        Ok(r) if ALLOWED.contains(&r.as_str()) => r,
        Ok(r) if !r.is_empty() => {
            tracing::warn!(
                role = %r,
                "OIDC_DEFAULT_ROLE is not an allowed non-admin role; using viewer"
            );
            "viewer".to_string()
        }
        _ => "viewer".to_string(),
    }
}

/// Load and deserialize a user's stored passkeys.
async fn load_user_passkeys(pool: &sqlx::PgPool, user_id: &str) -> Vec<Passkey> {
    auth::list_webauthn_credentials(pool, user_id)
        .await
        .unwrap_or_default()
        .into_iter()
        .filter_map(|r| serde_json::from_str::<Passkey>(&r.public_key).ok())
        .collect()
}

/// WebAuthn registration — start. Returns the W3C `CreationChallengeResponse`
/// (`{publicKey: ...}`) and stashes the in-flight ceremony state server-side,
/// keyed by the authenticated user.
async fn webauthn_register_options(
    State(state): State<AppState>,
    axum::Extension(auth_ctx): axum::Extension<AuthContext>,
) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    let user_id = &auth_ctx.user_id;
    let exclude: Vec<_> = load_user_passkeys(pool, user_id)
        .await
        .iter()
        .map(|p| p.cred_id().clone())
        .collect();
    let exclude = if exclude.is_empty() {
        None
    } else {
        Some(exclude)
    };

    match state.webauthn().start_passkey_registration(
        stable_user_uuid(user_id),
        user_id,
        user_id,
        exclude,
    ) {
        Ok((ccr, reg_state)) => {
            state
                .webauthn_reg()
                .insert(user_id.clone(), (reg_state, std::time::Instant::now()));
            Json(ccr).into_response()
        }
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": format!("registration start failed: {e}")})),
        )
            .into_response(),
    }
}

/// WebAuthn registration — finish. Verifies the attestation against the stored
/// ceremony state and persists the resulting `Passkey`.
async fn webauthn_register_verify(
    State(state): State<AppState>,
    axum::Extension(auth_ctx): axum::Extension<AuthContext>,
    Json(reg): Json<RegisterPublicKeyCredential>,
) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    let user_id = &auth_ctx.user_id;
    let Some((_, (reg_state, _))) = state.webauthn_reg().remove(user_id) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({"error": "no registration ceremony in progress"})),
        )
            .into_response();
    };

    let passkey = match state
        .webauthn()
        .finish_passkey_registration(&reg, &reg_state)
    {
        Ok(p) => p,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(
                    serde_json::json!({"error": format!("registration verification failed: {e}")}),
                ),
            )
                .into_response();
        }
    };

    let cred_id = b64url(passkey.cred_id().as_ref());
    let pk_json = serde_json::to_string(&passkey).unwrap_or_default();
    let id = uuid::Uuid::now_v7().to_string();

    match auth::create_webauthn_credential(pool, &id, user_id, &cred_id, &pk_json, 0, &[]).await {
        Ok(row) => (
            StatusCode::CREATED,
            Json(serde_json::json!({
                "verified": true,
                "credentialId": row.credential_id,
                "id": row.id,
            })),
        )
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": e.to_string()})),
        )
            .into_response(),
    }
}

/// WebAuthn authentication — start (step-up for the authenticated user). Returns
/// the W3C `RequestChallengeResponse` and stashes ceremony state.
async fn webauthn_authenticate_options(
    State(state): State<AppState>,
    axum::Extension(auth_ctx): axum::Extension<AuthContext>,
) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    let user_id = &auth_ctx.user_id;
    let passkeys = load_user_passkeys(pool, user_id).await;
    if passkeys.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({"error": "no registered passkeys for this user"})),
        )
            .into_response();
    }

    match state.webauthn().start_passkey_authentication(&passkeys) {
        Ok((rcr, auth_state)) => {
            state
                .webauthn_auth()
                .insert(user_id.clone(), (auth_state, std::time::Instant::now()));
            Json(rcr).into_response()
        }
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": format!("authentication start failed: {e}")})),
        )
            .into_response(),
    }
}

/// WebAuthn authentication — finish. Verifies the assertion against the stored
/// ceremony state; on success advances the signature counter and mints a fresh
/// access token for the SAME authenticated identity (no privilege change).
async fn webauthn_authenticate_verify(
    State(state): State<AppState>,
    axum::Extension(auth_ctx): axum::Extension<AuthContext>,
    Json(cred): Json<PublicKeyCredential>,
) -> impl IntoResponse {
    // A token acts with the role assigned to its user, a key with the narrower
    // one it was made for.
    if auth_ctx.auth_method == AuthMethod::ApiKey {
        return error(
            StatusCode::FORBIDDEN,
            "An API key cannot be exchanged for a session",
        );
    }
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    let user_id = &auth_ctx.user_id;
    let Some((_, (auth_state, _))) = state.webauthn_auth().remove(user_id) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({"error": "no authentication ceremony in progress"})),
        )
            .into_response();
    };

    let result = match state
        .webauthn()
        .finish_passkey_authentication(&cred, &auth_state)
    {
        Ok(r) => r,
        Err(e) => {
            return (
                StatusCode::UNAUTHORIZED,
                Json(serde_json::json!({"verified": false, "error": format!("assertion verification failed: {e}")})),
            )
                .into_response();
        }
    };

    // Advance the stored counter / backup flags if the authenticator reported a change.
    if result.needs_update() {
        let cred_id = b64url(result.cred_id().as_ref());
        if let Ok(rows) = auth::list_webauthn_credentials(pool, user_id).await
            && let Some(row) = rows.iter().find(|r| r.credential_id == cred_id)
            && let Ok(mut pk) = serde_json::from_str::<Passkey>(&row.public_key)
            && pk.update_credential(&result) == Some(true)
        {
            let pk_json = serde_json::to_string(&pk).unwrap_or_default();
            let _ =
                auth::update_webauthn_credential(pool, &cred_id, result.counter() as i64, &pk_json)
                    .await;
        }
    }

    let jwt_config = state.jwt_config();
    let token = match issue_access_token(
        jwt_config,
        user_id,
        &auth_ctx.base_role,
        &auth_ctx.permissions,
    ) {
        Ok(t) => t,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({"error": format!("Token generation failed: {e}")})),
            )
                .into_response();
        }
    };

    Json(serde_json::json!({
        "verified": true,
        "accessToken": token,
        "expiresIn": jwt_config.access_token_expiry_secs,
        "tokenType": "Bearer",
    }))
    .into_response()
}

async fn list_webauthn_credentials(
    State(state): State<AppState>,
    axum::Extension(auth_ctx): axum::Extension<AuthContext>,
) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    match auth::list_webauthn_credentials(pool, &auth_ctx.user_id).await {
        Ok(rows) => Json(serde_json::to_value(rows).unwrap()).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": e.to_string()})),
        )
            .into_response(),
    }
}

async fn delete_webauthn_credential(
    State(state): State<AppState>,
    axum::Extension(auth_ctx): axum::Extension<AuthContext>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    match auth::delete_webauthn_credential(pool, &id, &auth_ctx.user_id).await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({"error": "WebAuthn credential not found"})),
        )
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": e.to_string()})),
        )
            .into_response(),
    }
}

// ── Settings ─────────────────────────────────────────────────────────────

async fn get_auth_settings(State(state): State<AppState>) -> impl IntoResponse {
    let has_db = state.db().is_some();

    Json(serde_json::json!({
        "adminPasswordConfigured": admin_password_configured(),
        "databaseAvailable": has_db,
        "jwtEnabled": true,
        "apiKeyAuthEnabled": has_db,
    }))
    .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stable_user_uuid_is_deterministic() {
        // Same user id → same handle across calls (required for WebAuthn).
        assert_eq!(stable_user_uuid("alice"), stable_user_uuid("alice"));
        assert_ne!(stable_user_uuid("alice"), stable_user_uuid("bob"));
        // Non-nil and version-5.
        assert!(!stable_user_uuid("alice").is_nil());
    }

    #[test]
    fn auth_bodies_accept_camel_and_snake_case() {
        let l: LoginRequest =
            serde_json::from_str(r#"{"password":"x","rememberMe":true}"#).unwrap();
        assert!(l.remember_me);
        let l: LoginRequest =
            serde_json::from_str(r#"{"password":"x","remember_me":true}"#).unwrap();
        assert!(l.remember_me);
        let r: RefreshRequest = serde_json::from_str(r#"{"refreshToken":"t"}"#).unwrap();
        assert_eq!(r.refresh_token, "t");
        let r: RefreshRequest = serde_json::from_str(r#"{"refresh_token":"t"}"#).unwrap();
        assert_eq!(r.refresh_token, "t");
    }

    #[test]
    fn key_roles_never_exceed_their_creator() {
        let caller = |role: &str, scope: &[&str]| AuthContext {
            user_id: "u".into(),
            role: role.into(),
            role_grants: vec![],
            base_role: role.into(),
            permissions: scope.iter().map(|s| s.to_string()).collect(),
            auth_method: crate::auth::middleware::AuthMethod::Jwt,
            jti: None,
            exp: None,
        };
        assert!(may_issue_key_role(&caller("admin", &[]), "operator"));
        assert!(may_issue_key_role(&caller("admin", &["*:*"]), "admin"));
        assert!(may_issue_key_role(&caller("operator", &[]), "operator"));
        assert!(!may_issue_key_role(&caller("operator", &[]), "admin"));
        assert!(!may_issue_key_role(&caller("viewer", &[]), "service"));
        // The key would not carry the limits of the token that makes it.
        assert!(!may_issue_key_role(
            &caller("admin", &["auth:write"]),
            "admin"
        ));
        assert!(!may_issue_key_role(
            &caller("admin", &["auth:write"]),
            "viewer"
        ));
    }

    #[test]
    fn iso_ms_matches_js_to_iso_string() {
        assert_eq!(iso_ms(0).as_deref(), Some("1970-01-01T00:00:00.000Z"));
    }

    #[test]
    fn b64url_is_url_safe_unpadded() {
        let out = b64url(&[0xff, 0xfe, 0xfd]);
        assert!(!out.contains('+') && !out.contains('/') && !out.contains('='));
    }

    #[test]
    fn passkeys_stored_by_earlier_releases_still_load() {
        // Serialized by webauthn-rs 0.5, which 0.5.x releases shipped. A row
        // that no longer parses is skipped at login, so a format change would
        // silently take the user's passkeys away.
        let stored = r#"{"cred":{"cred_id":"AQID-vv8","cred":{"type_":"ES256","key":{"EC_EC2":{"curve":"SECP256R1","x":"axfR8uEsQkf4vOblY6RA8ncDfYEt6zOg9KE5RdiYwpY","y":"T-NC4v4af5uO5-tKfA-eFivOM1drMV7Oy7ZAaDe_UfU"}}},"counter":7,"transports":["internal","hybrid"],"user_verified":true,"backup_eligible":true,"backup_state":false,"registration_policy":"required","extensions":{"cred_protect":"NotRequested","hmac_create_secret":"NotRequested","appid":"NotRequested","cred_props":"NotRequested"},"attestation":{"data":"None","metadata":"None"},"attestation_format":"none"}}"#;
        let passkey: Passkey = serde_json::from_str(stored).unwrap();
        assert_eq!(passkey.cred_id().as_slice(), [1, 2, 3, 250, 251, 252]);
        // Written back after a login (the counter moves), it must load again.
        let rewritten = serde_json::to_string(&passkey).unwrap();
        assert!(serde_json::from_str::<Passkey>(&rewritten).is_ok());
    }

    #[test]
    fn argon2_hashes_from_earlier_releases_still_verify() {
        // Made with argon2 0.5, which 0.5.x releases shipped: an upgrade must
        // not lock out an admin whose hash is in SECUREYEOMAN_ADMIN_PASSWORD_HASH.
        let id = "$argon2id$v=19$m=19456,t=2,p=1$dGVzdHNhbHR0ZXN0c2FsdA$H5kte1C04nHVC+PRVIQedqq4M3OynSCRYypnKjz9uLU";
        let i = "$argon2i$v=19$m=65536,t=3,p=4$dGVzdHNhbHR0ZXN0c2FsdA$vRZL+XLBL50B1mPiouGfi2wcT3GyxRZbDoK5ts1OAlA";
        for hash in [id, i] {
            assert!(matches_argon2_hash("correct horse", hash), "{hash}");
            assert!(!matches_argon2_hash("wrong password", hash), "{hash}");
        }
        assert!(!matches_argon2_hash("correct horse", "not a hash"));
        assert!(!matches_argon2_hash("", ""));
    }

    #[test]
    fn argon2_hashes_made_now_verify() {
        use argon2::PasswordHasher;
        let hash = argon2::Argon2::default()
            .hash_password(b"correct horse")
            .unwrap()
            .to_string();
        assert!(matches_argon2_hash("correct horse", &hash));
        assert!(!matches_argon2_hash("wrong password", &hash));
    }
}
