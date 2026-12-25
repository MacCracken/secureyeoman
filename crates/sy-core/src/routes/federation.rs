//! Federation routes — peer node management, health, and federated learning.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post, put};
use axum::{Json, Router};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use serde::Deserialize;

use crate::crypto;
use crate::db::federation::{self, FederatedSessionRow, PeerFeatures};
use crate::routes::Page;
use crate::routes::respond::{db_unavailable, error, internal_error, not_implemented};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        // Existing peer management
        .route("/api/v1/federation/peers", get(list_peers))
        .route("/api/v1/federation/peers", post(create_peer))
        .route("/api/v1/federation/peers/{id}", delete(delete_peer))
        .route(
            "/api/v1/federation/peers/{id}/features",
            put(update_peer_features),
        )
        .route(
            "/api/v1/federation/peers/{id}/health",
            post(peer_health_check),
        )
        // Federated learning — sessions
        .route("/api/v1/federated/sessions", get(list_federated_sessions))
        .route("/api/v1/federated/sessions", post(create_federated_session))
        .route(
            "/api/v1/federated/sessions/{sessionId}",
            get(get_federated_session),
        )
        .route(
            "/api/v1/federated/sessions/{sessionId}/pause",
            post(pause_federated_session),
        )
        .route(
            "/api/v1/federated/sessions/{sessionId}/resume",
            post(resume_federated_session),
        )
        .route(
            "/api/v1/federated/sessions/{sessionId}/cancel",
            post(cancel_federated_session),
        )
        // Federated learning — participants
        .route(
            "/api/v1/federated/participants",
            get(list_federated_participants),
        )
        .route(
            "/api/v1/federated/participants",
            post(register_federated_participant),
        )
        .route(
            "/api/v1/federated/participants/{participantId}/heartbeat",
            post(participant_heartbeat),
        )
        // Federated learning — rounds
        .route(
            "/api/v1/federated/sessions/{sessionId}/rounds",
            get(list_session_rounds),
        )
        .route(
            "/api/v1/federated/sessions/{sessionId}/rounds",
            post(create_session_round),
        )
        .route("/api/v1/federated/rounds/{roundId}", get(get_round))
        // Federated learning — model updates
        .route(
            "/api/v1/federated/rounds/{roundId}/updates",
            post(submit_model_update),
        )
        .route(
            "/api/v1/federated/rounds/{roundId}/updates",
            get(list_round_updates),
        )
        .route(
            "/api/v1/federated/rounds/{roundId}/aggregate",
            post(aggregate_round),
        )
        // Personality import from federated peers
        .route(
            "/api/v1/federation/personalities/import",
            post(import_personality),
        )
}

/// GET /api/v1/federation/peers — `{ peers }`, never with their secrets.
async fn list_peers(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match federation::list_peers(pool).await {
        Ok(peers) => Json(serde_json::json!({ "peers": peers })).into_response(),
        Err(e) => internal_error(e),
    }
}

/// Peer secrets are stored as the TS gateway stored them, so peers added
/// there keep working: AES-256-GCM under a key derived from the token secret,
/// base64 of iv (12 bytes), tag (16 bytes) and ciphertext.
const IV_LEN: usize = 12;
const TAG_LEN: usize = 16;

fn secret_key(token_secret: &str) -> Result<Vec<u8>, String> {
    crypto::hkdf_sha256(
        token_secret.as_bytes(),
        b"secureyeoman-federation-v1",
        b"federation-peer-secret-v1",
        32,
    )
}

fn encrypt_secret(secret: &str, token_secret: &str) -> Result<String, String> {
    let iv = crypto::random_bytes(IV_LEN);
    let key = secret_key(token_secret)?;
    let sealed = crypto::aes_256_gcm_encrypt(secret.as_bytes(), &key, &iv)?;
    // Ours appends the tag; the stored format has it in front.
    let (ciphertext, tag) = sealed.split_at(sealed.len() - TAG_LEN);
    Ok(BASE64.encode([iv.as_slice(), tag, ciphertext].concat()))
}

fn decrypt_secret(stored: &str, token_secret: &str) -> Result<String, String> {
    let bytes = BASE64.decode(stored).map_err(|e| e.to_string())?;
    if bytes.len() < IV_LEN + TAG_LEN {
        return Err("stored peer secret is too short".to_string());
    }
    let (iv, rest) = bytes.split_at(IV_LEN);
    let (tag, ciphertext) = rest.split_at(TAG_LEN);
    let key = secret_key(token_secret)?;
    let plain = crypto::aes_256_gcm_decrypt(&[ciphertext, tag].concat(), &key, iv)?;
    String::from_utf8(plain).map_err(|e| e.to_string())
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct CreatePeerRequest {
    url: String,
    name: String,
    shared_secret: String,
}

/// POST /api/v1/federation/peers — 201 `{ peer }`; its status is `unknown`
/// until a health check.
async fn create_peer(
    State(state): State<AppState>,
    Json(body): Json<CreatePeerRequest>,
) -> Response {
    let (url, name) = (body.url.trim(), body.name.trim());
    if url.is_empty() || name.is_empty() || body.shared_secret.is_empty() {
        return error(
            StatusCode::BAD_REQUEST,
            "url, name and sharedSecret are required",
        );
    }
    if !crate::net::is_public_http_url(url) {
        return error(
            StatusCode::BAD_REQUEST,
            "url must be an http(s) URL that does not point to a private or loopback address",
        );
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let encrypted = match encrypt_secret(&body.shared_secret, &state.jwt_config().secret) {
        Ok(encrypted) => encrypted,
        Err(e) => {
            tracing::error!(error = %e, "encrypting a federation peer secret failed");
            return error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error");
        }
    };
    let id = uuid::Uuid::now_v7().to_string();
    let hash = crypto::sha256(body.shared_secret.as_bytes());
    match federation::create_peer(pool, &id, name, url, &hash, &encrypted).await {
        Ok(peer) => (
            StatusCode::CREATED,
            Json(serde_json::json!({ "peer": peer })),
        )
            .into_response(),
        Err(sqlx::Error::Database(db)) if db.is_unique_violation() => {
            error(StatusCode::CONFLICT, "A peer with this url already exists")
        }
        Err(e) => internal_error(e),
    }
}

async fn delete_peer(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match federation::delete_peer(pool, &id).await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => peer_not_found(),
        Err(e) => internal_error(e),
    }
}

fn peer_not_found() -> Response {
    error(StatusCode::NOT_FOUND, "Peer not found")
}

/// PUT /api/v1/federation/peers/{id}/features — the flags to change, bare:
/// `{ knowledge?, marketplace?, personalities? }`; `{ ok: true }`.
async fn update_peer_features(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(features): Json<PeerFeatures>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match federation::update_peer_features(pool, &id, &features).await {
        Ok(true) => Json(serde_json::json!({ "ok": true })).into_response(),
        Ok(false) => peer_not_found(),
        Err(e) => internal_error(e),
    }
}

/// How long a peer may take to answer a health check.
const HEALTH_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// Whether the peer at `url` answers `/health` (which both gateways serve).
async fn peer_answers(url: &str, secret: &str) -> bool {
    let Some(client) = crate::net::public_client() else {
        return false;
    };
    client
        .get(format!("{}/health", url.trim_end_matches('/')))
        .bearer_auth(secret)
        .timeout(HEALTH_TIMEOUT)
        .send()
        .await
        .is_ok_and(|r| r.status().is_success())
}

/// POST /api/v1/federation/peers/{id}/health — call the peer and record what
/// came of it; `{ status: "online" | "offline" }`.
async fn peer_health_check(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let (url, encrypted) = match federation::peer_credentials(pool, &id).await {
        Ok(Some(credentials)) => credentials,
        Ok(None) => return peer_not_found(),
        Err(e) => return internal_error(e),
    };
    // Without its secret a peer is of no use: offline, as in TS.
    let online = match decrypt_secret(&encrypted, &state.jwt_config().secret) {
        Ok(secret) => peer_answers(&url, &secret).await,
        Err(e) => {
            tracing::error!(peer = %id, error = %e, "cannot decrypt the federation peer secret");
            false
        }
    };
    match federation::record_peer_health(pool, &id, online).await {
        Ok(()) => {
            let status = if online { "online" } else { "offline" };
            Json(serde_json::json!({ "status": status })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

// ============================================================
// Federated learning (TS `federated-routes.ts`). sy-core stores its
// sessions, participants and rounds but has nothing that trains or
// aggregates, so what would start such work answers 501.
// ============================================================

/// `{ items, total }`, the shape of every federated list.
fn items<T: serde::Serialize>(rows: &[T], total: i64) -> Response {
    Json(serde_json::json!({ "items": rows, "total": total })).into_response()
}

/// The row, or 404 with `missing`.
fn one<T: serde::Serialize>(row: Result<Option<T>, sqlx::Error>, missing: &str) -> Response {
    match row {
        Ok(Some(row)) => Json(row).into_response(),
        Ok(None) => error(StatusCode::NOT_FOUND, missing),
        Err(e) => internal_error(e),
    }
}

const NO_SESSION: &str = "Session not found";

#[derive(Deserialize)]
struct StatusQuery {
    status: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

impl StatusQuery {
    fn page(&self) -> Page {
        Page {
            limit: self.limit,
            offset: self.offset,
        }
    }
}

async fn list_federated_sessions(
    State(state): State<AppState>,
    Query(q): Query<StatusQuery>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let page = q.page();
    match federation::list_federated_sessions(
        pool,
        q.status.as_deref(),
        page.limit(50),
        page.offset(),
    )
    .await
    {
        Ok((rows, total)) => items(&rows, total),
        Err(e) => internal_error(e),
    }
}

async fn get_federated_session(
    State(state): State<AppState>,
    Path(session_id): Path<String>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    one(
        federation::get_federated_session(pool, &session_id).await,
        NO_SESSION,
    )
}

async fn create_federated_session() -> Response {
    not_implemented("Federated sessions cannot be created: this server does not run training")
}

/// Move a session from one of `from` to `status`: 404 when it does not
/// exist, 409 when it is in another state.
async fn move_session(
    state: &AppState,
    session_id: &str,
    from: &[&str],
    status: &str,
    done: impl FnOnce(FederatedSessionRow) -> Response,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match federation::set_federated_session_status(pool, session_id, from, status).await {
        Ok(Some(session)) => return done(session),
        Ok(None) => {}
        Err(e) => return internal_error(e),
    }
    match federation::get_federated_session(pool, session_id).await {
        Ok(Some(session)) => error(
            StatusCode::CONFLICT,
            format!("The session is {}", session.status),
        ),
        Ok(None) => error(StatusCode::NOT_FOUND, NO_SESSION),
        Err(e) => internal_error(e),
    }
}

/// POST …/pause — the session, bare.
async fn pause_federated_session(
    State(state): State<AppState>,
    Path(session_id): Path<String>,
) -> Response {
    let session = |s: FederatedSessionRow| Json(s).into_response();
    move_session(
        &state,
        &session_id,
        &["active", "paused"],
        "paused",
        session,
    )
    .await
}

/// POST …/resume — the session, bare.
async fn resume_federated_session(
    State(state): State<AppState>,
    Path(session_id): Path<String>,
) -> Response {
    let session = |s: FederatedSessionRow| Json(s).into_response();
    move_session(&state, &session_id, &["paused"], "active", session).await
}

/// POST …/cancel — `{ ok: true }`.
async fn cancel_federated_session(
    State(state): State<AppState>,
    Path(session_id): Path<String>,
) -> Response {
    let ok = |_| Json(serde_json::json!({ "ok": true })).into_response();
    let from = ["active", "paused", "cancelled"];
    move_session(&state, &session_id, &from, "cancelled", ok).await
}

async fn list_federated_participants(
    State(state): State<AppState>,
    Query(q): Query<StatusQuery>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let page = q.page();
    match federation::list_federated_participants(
        pool,
        q.status.as_deref(),
        page.limit(100),
        page.offset(),
    )
    .await
    {
        Ok((rows, total)) => items(&rows, total),
        Err(e) => internal_error(e),
    }
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct RegisterParticipantRequest {
    peer_id: String,
    name: String,
    dataset_size: i32,
}

async fn register_federated_participant(
    State(state): State<AppState>,
    Json(body): Json<RegisterParticipantRequest>,
) -> Response {
    let (peer_id, name) = (body.peer_id.trim(), body.name.trim());
    if peer_id.is_empty() || name.is_empty() {
        return error(StatusCode::BAD_REQUEST, "peerId and name are required");
    }
    if body.dataset_size < 0 {
        return error(StatusCode::BAD_REQUEST, "datasetSize must not be negative");
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let id = format!("fp-{}", uuid::Uuid::now_v7());
    match federation::register_federated_participant(pool, &id, peer_id, name, body.dataset_size)
        .await
    {
        Ok(participant) => (StatusCode::CREATED, Json(participant)).into_response(),
        Err(e) => internal_error(e),
    }
}

async fn participant_heartbeat(
    State(state): State<AppState>,
    Path(participant_id): Path<String>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match federation::participant_heartbeat(pool, &participant_id).await {
        Ok(true) => Json(serde_json::json!({ "ok": true })).into_response(),
        Ok(false) => error(StatusCode::NOT_FOUND, "Participant not found"),
        Err(e) => internal_error(e),
    }
}

async fn list_session_rounds(
    State(state): State<AppState>,
    Path(session_id): Path<String>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match federation::list_session_rounds(pool, &session_id).await {
        Ok(rounds) => items(&rounds, rounds.len() as i64),
        Err(e) => internal_error(e),
    }
}

async fn create_session_round() -> Response {
    not_implemented("Rounds cannot be started: this server does not run training")
}

async fn get_round(State(state): State<AppState>, Path(round_id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    one(
        federation::get_round(pool, &round_id).await,
        "Round not found",
    )
}

async fn submit_model_update() -> Response {
    not_implemented("Model updates are not accepted: this server cannot aggregate them")
}

async fn list_round_updates(
    State(state): State<AppState>,
    Path(round_id): Path<String>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match federation::list_round_updates(pool, &round_id).await {
        Ok(updates) => items(&updates, updates.len() as i64),
        Err(e) => internal_error(e),
    }
}

async fn aggregate_round() -> Response {
    not_implemented("Rounds cannot be aggregated: this server has no aggregator for model updates")
}

/// Bundles are encrypted by the exporting peer, and nothing here can open or
/// create one yet.
async fn import_personality() -> impl IntoResponse {
    (
        StatusCode::NOT_IMPLEMENTED,
        Json(serde_json::json!({
            "error": "Importing a personality bundle is not supported by this server yet",
        })),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn peer_secrets_round_trip_and_need_the_token_secret() {
        let stored = encrypt_secret("s3cret", "token-secret").unwrap();
        assert_eq!(decrypt_secret(&stored, "token-secret").unwrap(), "s3cret");
        assert!(decrypt_secret(&stored, "another").is_err());
        assert!(decrypt_secret("AAAA", "token-secret").is_err());
        assert_ne!(stored, encrypt_secret("s3cret", "token-secret").unwrap());
    }

    /// Made by the TS gateway's `encryptSecret('shared', 'token-secret')`.
    #[test]
    fn peer_secrets_stored_by_the_ts_gateway_decrypt() {
        let stored = "SUZp0WJqRF6w0kY6x4CAkU1pxnLLu9wsNE1UWulJdFXgfA==";
        assert_eq!(decrypt_secret(stored, "token-secret").unwrap(), "shared");
    }
}
