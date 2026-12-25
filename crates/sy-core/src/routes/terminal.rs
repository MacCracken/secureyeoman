//! Terminal routes — command execution and environment detection.
//!
//! sy-core has no execution sandbox to run these in, so every operation
//! answers 501 and the health route says that no sandbox is available.

use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};

use super::not_implemented;
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/terminal/execute", post(execute_command))
        .route("/api/v1/terminal/health", get(terminal_health))
        .route("/api/v1/terminal/tech-stack", get(detect_tech_stack))
        .route("/api/v1/terminal/worktrees", get(worktrees).post(worktrees))
        .route(
            "/api/v1/terminal/worktrees/{id}",
            get(worktrees).delete(worktrees),
        )
}

async fn execute_command() -> Response {
    not_implemented("Running terminal commands")
}

async fn detect_tech_stack() -> Response {
    not_implemented("Tech stack detection")
}

async fn worktrees() -> Response {
    not_implemented("Git worktree management")
}

/// GET /api/v1/terminal/health
async fn terminal_health() -> impl IntoResponse {
    Json(serde_json::json!({
        "status": "unavailable",
        "sandboxAvailable": false,
    }))
}
