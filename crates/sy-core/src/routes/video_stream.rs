//! Video stream routes. sy-core has no capture source to stream from, so no
//! session can be started and there are none.

use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};

use crate::routes::respond::{not_found, not_implemented};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/video/stream/sessions", get(list_sessions))
        .route("/api/v1/video/stream/sources", get(list_sources))
        .route("/api/v1/video/stream/start", post(start_stream))
        .route("/api/v1/video/stream/{id}", get(no_session))
        .route("/api/v1/video/stream/{id}/stop", post(no_session))
}

async fn list_sessions() -> Response {
    Json(serde_json::json!({ "sessions": [] })).into_response()
}

async fn list_sources() -> Response {
    Json(serde_json::json!({ "sources": [] })).into_response()
}

async fn start_stream() -> Response {
    not_implemented("sy-core has no screen or camera to stream from yet")
}

async fn no_session() -> Response {
    not_found("Session")
}
