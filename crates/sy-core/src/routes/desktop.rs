//! Desktop routes. sy-core cannot see or control a screen, so everything the
//! MCP desktop tools ask for (screenshots, windows, mouse, keyboard,
//! clipboard, recording) answers 501.

use axum::response::{IntoResponse, Response};
use axum::routing::{any, get};
use axum::{Json, Router};

use crate::routes::respond::not_implemented;
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/desktop/recording/active", get(active_recordings))
        .route("/api/v1/desktop/{*action}", any(no_desktop))
}

/// GET /api/v1/desktop/recording/active — `{ recordings }`: none, as none can
/// be started.
async fn active_recordings() -> Response {
    Json(serde_json::json!({ "recordings": [] })).into_response()
}

async fn no_desktop() -> Response {
    not_implemented("sy-core cannot capture or control a desktop yet")
}
