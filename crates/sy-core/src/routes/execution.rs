//! Execution routes — sessions, history and approvals of sandboxed code
//! execution (TS `execution-routes.ts`). sy-core runs no code itself.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use serde::Deserialize;

use crate::auth::middleware::AuthContext;
use crate::db::execution;
use crate::routes::respond::{db_unavailable, error, internal_error, not_implemented};
use crate::routes::{Page, audit_action};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/execution/history", get(list_executions))
        .route("/api/v1/execution/run", post(run_execution))
        .route("/api/v1/execution/sessions", get(list_sessions))
        .route(
            "/api/v1/execution/sessions/{id}",
            get(get_session).delete(delete_session),
        )
        .route("/api/v1/execution/config", get(get_config))
        .route(
            "/api/v1/execution/approve/{id}",
            post(approve_execution).delete(reject_execution),
        )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HistoryQuery {
    session_id: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

/// GET /api/v1/execution/history — newest first; `{ executions, total }`.
async fn list_executions(State(state): State<AppState>, Query(q): Query<HistoryQuery>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let page = Page {
        limit: q.limit,
        offset: q.offset,
    };
    match execution::list_executions(pool, q.session_id.as_deref(), page.limit(20), page.offset())
        .await
    {
        Ok((executions, total)) => {
            Json(serde_json::json!({ "executions": executions, "total": total })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

async fn run_execution() -> Response {
    not_implemented("Code cannot be run: this server has no execution sandbox runner")
}

/// GET /api/v1/execution/sessions — newest first; `{ sessions, total }`.
async fn list_sessions(State(state): State<AppState>, Query(page): Query<Page>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match execution::list_sessions(pool, page.limit(20), page.offset()).await {
        Ok((sessions, total)) => {
            Json(serde_json::json!({ "sessions": sessions, "total": total })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

async fn get_session(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match execution::get_session(pool, &id).await {
        Ok(Some(row)) => Json(row).into_response(),
        Ok(None) => error(StatusCode::NOT_FOUND, "Session not found"),
        Err(e) => internal_error(e),
    }
}

/// DELETE /api/v1/execution/sessions/{id} — terminate an active session;
/// its history is kept (TS `terminateSession`).
async fn delete_session(
    State(state): State<AppState>,
    auth: Option<Extension<AuthContext>>,
    Path(id): Path<String>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match execution::terminate_session(pool, &id).await {
        Ok(true) => {
            audit_action(
                &state,
                auth,
                "session_terminated",
                "Execution session terminated",
                serde_json::json!({ "sessionId": id }),
            );
            StatusCode::NO_CONTENT.into_response()
        }
        Ok(false) => error(StatusCode::NOT_FOUND, "Session not found or not active"),
        Err(e) => internal_error(e),
    }
}

/// Decide a pending approval; both decisions answer `{ approval }`, which is
/// what the dashboard's client reads.
async fn resolve(
    state: AppState,
    auth: Option<Extension<AuthContext>>,
    id: &str,
    approved: bool,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match execution::resolve_approval(pool, id, approved).await {
        Ok(Some(approval)) => {
            let (event, message) = if approved {
                ("execution_approved", "Code execution approved")
            } else {
                ("execution_rejected", "Code execution rejected")
            };
            audit_action(
                &state,
                auth,
                event,
                message,
                serde_json::json!({ "approvalId": id, "requestId": approval.request_id }),
            );
            Json(serde_json::json!({ "approval": approval })).into_response()
        }
        Ok(None) => error(StatusCode::NOT_FOUND, "Pending approval not found"),
        Err(e) => internal_error(e),
    }
}

/// POST /api/v1/execution/approve/{id}
async fn approve_execution(
    State(state): State<AppState>,
    auth: Option<Extension<AuthContext>>,
    Path(id): Path<String>,
) -> Response {
    resolve(state, auth, &id, true).await
}

/// DELETE /api/v1/execution/approve/{id} — reject it.
async fn reject_execution(
    State(state): State<AppState>,
    auth: Option<Extension<AuthContext>>,
    Path(id): Path<String>,
) -> Response {
    resolve(state, auth, &id, false).await
}

/// GET /api/v1/execution/config — `{ config }`.
async fn get_config() -> Response {
    Json(serde_json::json!({ "config": { "enabled": false, "allowedRuntimes": [] } }))
        .into_response()
}
