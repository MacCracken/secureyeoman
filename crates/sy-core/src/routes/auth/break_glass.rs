//! Break-glass — emergency access with an offline recovery key, for when
//! nobody can sign in (TS `break-glass.ts`). Every step leaves a trace in the
//! audit log.

use std::net::SocketAddr;

use axum::extract::{ConnectInfo, Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::auth::jwt::{JwtConfig, issue_access_token, validate_token};
use crate::auth::middleware::AuthContext;
use crate::auth::principal::BREAK_GLASS_USER;
use crate::db::audit::{self, NewAuditEntry};
use crate::db::auth::{self, BreakGlassSessionRow};
use crate::routes::respond::{bad_request, db_unavailable, error, internal_error};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        // Public: the recovery key is the credential.
        .route("/api/v1/auth/break-glass", post(activate))
        .route("/api/v1/admin/break-glass/sessions", get(list_sessions))
        .route(
            "/api/v1/admin/break-glass/revoke/{id}",
            post(revoke_session),
        )
        .route("/api/v1/admin/break-glass/rotate", post(rotate_key))
}

/// How long emergency access lasts.
const SESSION_SECS: u64 = 3600;

/// Written here and not queued, as a full queue drops entries.
async fn audit_now(state: &AppState, entry: NewAuditEntry) -> Result<(), Response> {
    let (Some(pool), Some(trail)) = (state.db(), state.audit()) else {
        return Err(db_unavailable());
    };
    match audit::append(pool, trail.signing_key(), &entry).await {
        Ok(_) => Ok(()),
        Err(e) => {
            tracing::error!(error = %e, "break-glass refused: the audit entry could not be written");
            Err(error(
                StatusCode::SERVICE_UNAVAILABLE,
                "Break-glass access must be audited, and the audit log cannot be written",
            ))
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ActivateRequest {
    #[serde(default)]
    recovery_key: String,
}

/// POST /api/v1/auth/break-glass — `{ token, expiresAt, sessionId, tokenType,
/// message }` for the recovery key: an hour of full access.
async fn activate(
    State(state): State<AppState>,
    // Absent when the router is driven without `ConnectInfo` (tests).
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    Json(body): Json<ActivateRequest>,
) -> Result<Response, Response> {
    let recovery_key = body.recovery_key.trim();
    if recovery_key.is_empty() {
        return Err(bad_request("recoveryKey is required"));
    }
    let pool = state.db().ok_or_else(db_unavailable)?;
    let ip = crate::middleware::client_ip::client_ip_from(
        peer.map(|Extension(ConnectInfo(p))| p),
        &headers,
        state.trusted_proxies(),
    );

    let key = auth::active_recovery_key(pool)
        .await
        .map_err(internal_error)?;
    let given = crate::crypto::sha256(recovery_key.as_bytes());
    let refusal = match &key {
        None => Some(("no_key", "No break-glass recovery key has been configured")),
        Some((_, hash)) if !crate::crypto::secure_compare(given.as_bytes(), hash.as_bytes()) => {
            Some(("invalid_key", "Invalid recovery key"))
        }
        Some(_) => None,
    };
    if let Some((reason, message)) = refusal {
        state.audit_event(
            NewAuditEntry::new(
                "break_glass_activation_failed",
                "warn",
                "Break-glass activation failed",
            )
            .metadata(json!({ "ip": ip, "reason": reason })),
        );
        return Err(error(StatusCode::UNAUTHORIZED, message));
    }

    let jwt_config = JwtConfig {
        access_token_expiry_secs: SESSION_SECS,
        ..state.jwt_config().clone()
    };
    let token = issue_access_token(&jwt_config, BREAK_GLASS_USER, "admin", &["*:*".into()]);
    // The session is known by its token's id, so that revoking one ends both.
    let (token, claims) = token
        .and_then(|token| validate_token(&jwt_config, &token).map(|claims| (token, claims)))
        .map_err(|e| {
            tracing::error!(error = %e, "could not issue a break-glass token");
            error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
        })?;
    let session = BreakGlassSessionRow {
        id: claims.jti,
        recovery_key_id: key.map(|(id, _)| id).unwrap_or_default(),
        created_at: (claims.iat as i64) * 1000,
        expires_at: (claims.exp as i64) * 1000,
        ip_address: Some(ip),
        revoked_at: None,
    };
    auth::create_break_glass_session(pool, &session)
        .await
        .map_err(internal_error)?;
    let entry = NewAuditEntry::new(
        "break_glass_activated",
        "warn",
        "Break-glass session activated",
    )
    .user(BREAK_GLASS_USER)
    .metadata(json!({
        "sessionId": session.id,
        "ip": session.ip_address,
        "expiresAt": session.expires_at,
    }));
    if let Err(refused) = audit_now(&state, entry).await {
        // Nobody gets the token, so the session never was.
        let _ = auth::revoke_break_glass_session(pool, &session.id, BREAK_GLASS_USER).await;
        return Err(refused);
    }
    Ok(Json(json!({
        "token": token,
        "expiresAt": session.expires_at,
        "sessionId": session.id,
        "tokenType": "Bearer",
        "message": "Break-glass session activated. This token expires in 1 hour. Rotate your recovery key after recovery.",
    }))
    .into_response())
}

fn session_json(row: &BreakGlassSessionRow, now: i64) -> Value {
    json!({
        "id": row.id,
        "recoveryKeyId": row.recovery_key_id,
        "createdAt": row.created_at,
        "expiresAt": row.expires_at,
        "ipAddress": row.ip_address,
        "revokedAt": row.revoked_at,
        "isActive": row.revoked_at.is_none() && row.expires_at > now,
    })
}

/// GET /api/v1/admin/break-glass/sessions — `{ sessions }`, newest first.
async fn list_sessions(State(state): State<AppState>) -> Result<Response, Response> {
    let pool = state.db().ok_or_else(db_unavailable)?;
    let rows = auth::list_break_glass_sessions(pool)
        .await
        .map_err(internal_error)?;
    let now = chrono::Utc::now().timestamp_millis();
    let sessions: Vec<Value> = rows.iter().map(|row| session_json(row, now)).collect();
    Ok(Json(json!({ "sessions": sessions })).into_response())
}

/// POST /api/v1/admin/break-glass/revoke/{id} — `{ revoked, sessionId }`; the
/// session's token stops working at once.
async fn revoke_session(
    State(state): State<AppState>,
    Extension(auth_ctx): Extension<AuthContext>,
    Path(id): Path<String>,
) -> Result<Response, Response> {
    let pool = state.db().ok_or_else(db_unavailable)?;
    if !auth::revoke_break_glass_session(pool, &id, BREAK_GLASS_USER)
        .await
        .map_err(internal_error)?
    {
        return Err(error(
            StatusCode::NOT_FOUND,
            "Session not found or already revoked",
        ));
    }
    state.audit_event(
        NewAuditEntry::new(
            "break_glass_session_revoked",
            "info",
            "Break-glass session revoked",
        )
        .user(&auth_ctx.user_id)
        .metadata(json!({ "sessionId": id })),
    );
    Ok(Json(json!({ "revoked": true, "sessionId": id })).into_response())
}

/// POST /api/v1/admin/break-glass/rotate — 201 `{ recoveryKey, message }`. The
/// key is shown this once; only its hash is stored. Any earlier key stops
/// working. Whoever has the key has full access, so it takes full access to get
/// one.
async fn rotate_key(
    State(state): State<AppState>,
    Extension(auth_ctx): Extension<AuthContext>,
) -> Result<Response, Response> {
    if !auth_ctx.is_unlimited_admin() {
        return Err(error(
            StatusCode::FORBIDDEN,
            "Only an administrator with an unscoped token can create a recovery key",
        ));
    }
    let pool = state.db().ok_or_else(db_unavailable)?;
    let key_id = uuid::Uuid::now_v7().to_string();
    // Hexadecimal, as it may have to be typed from paper.
    let recovery_key = crate::crypto::sha256(&crate::crypto::random_bytes(32));
    let entry = NewAuditEntry::new(
        "break_glass_key_generated",
        "warn",
        "Break-glass recovery key generated",
    )
    .user(&auth_ctx.user_id)
    .metadata(json!({ "keyId": key_id }));
    // First, as a failure in between must leave the old key working: the new one
    // is not shown then.
    audit_now(&state, entry).await?;
    let key_hash = crate::crypto::sha256(recovery_key.as_bytes());
    auth::rotate_recovery_key(pool, &key_id, &key_hash)
        .await
        .map_err(internal_error)?;
    Ok((
        StatusCode::CREATED,
        Json(json!({
            "recoveryKey": recovery_key,
            "message": "New recovery key generated. Store it securely offline. This is the ONLY time it will be shown.",
        })),
    )
        .into_response())
}
