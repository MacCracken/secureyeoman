//! Comms routes — peer-to-peer encrypted communication via sy-crypto.
//!
//! There is no identity, transport or peer store yet: the lists are empty, and
//! adding a peer or moving a message answers 501.

use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router};

use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/comms/identity", get(get_identity))
        .route("/api/v1/comms/peers", get(list_peers))
        .route("/api/v1/comms/peers/{id}", post(no_transport))
        .route("/api/v1/comms/send", post(no_transport))
        .route("/api/v1/comms/log", get(message_log))
        .route("/api/v1/comms/message", post(no_transport))
}

/// GET /api/v1/comms/identity — get local comms identity.
async fn get_identity() -> impl IntoResponse {
    // In production this would read from sy-crypto's identity store.
    Json(serde_json::json!({
        "publicKey": serde_json::Value::Null,
        "fingerprint": serde_json::Value::Null,
        "status": "not_initialized",
        "message": "sy-crypto identity not yet initialized",
    }))
    .into_response()
}

/// GET /api/v1/comms/peers — list known peers.
async fn list_peers() -> impl IntoResponse {
    Json(serde_json::json!({
        "peers": [],
        "total": 0,
        "message": "Peer discovery not yet connected",
    }))
    .into_response()
}

/// GET /api/v1/comms/log — message log.
async fn message_log() -> impl IntoResponse {
    Json(serde_json::json!({
        "messages": [],
        "total": 0,
        "message": "Message log not yet connected",
    }))
    .into_response()
}

async fn no_transport() -> impl IntoResponse {
    crate::routes::respond::not_implemented(
        "Peer messaging needs a comms identity and transport, which sy-core does not have yet",
    )
}
