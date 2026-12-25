//! Browser automation routes — the sessions recorded so far (TS
//! `browser-routes.ts`). As there, they are off unless the MCP setting
//! `exposeBrowser` is on: sessions hold screenshots.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;

use crate::db::browser;
use crate::routes::Page;
use crate::routes::respond::{db_unavailable, error, internal_error, not_found};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/browser/config", get(get_config))
        .route("/api/v1/browser/sessions", get(list_sessions))
        .route("/api/v1/browser/sessions/stats", get(session_stats))
        .route("/api/v1/browser/sessions/{id}", get(get_session))
        .route("/api/v1/browser/sessions/{id}/close", post(close_session))
}

/// The database, once browser automation is known to be on.
async fn enabled(state: &AppState) -> Result<&sqlx::PgPool, Response> {
    let pool = state.db().ok_or_else(db_unavailable)?;
    let config = super::mcp::load_mcp_config(pool)
        .await
        .map_err(internal_error)?;
    if config["exposeBrowser"] != true {
        return Err(error(
            StatusCode::FORBIDDEN,
            "Forbidden: Browser automation is disabled",
        ));
    }
    Ok(pool)
}

async fn get_config(State(state): State<AppState>) -> Response {
    match enabled(&state).await {
        Ok(_) => Json(serde_json::json!({ "exposeBrowser": true })).into_response(),
        Err(refusal) => refusal,
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionQuery {
    status: Option<String>,
    tool_name: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

/// GET /api/v1/browser/sessions — newest first; `{ sessions, total }`.
async fn list_sessions(State(state): State<AppState>, Query(q): Query<SessionQuery>) -> Response {
    let pool = match enabled(&state).await {
        Ok(pool) => pool,
        Err(refusal) => return refusal,
    };
    let page = Page {
        limit: q.limit,
        offset: q.offset,
    };
    match browser::list_sessions(
        pool,
        q.status.as_deref(),
        q.tool_name.as_deref(),
        page.limit(20),
        page.offset(),
    )
    .await
    {
        Ok((sessions, total)) => {
            Json(serde_json::json!({ "sessions": sessions, "total": total })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

async fn get_session(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let pool = match enabled(&state).await {
        Ok(pool) => pool,
        Err(refusal) => return refusal,
    };
    match browser::get_session(pool, &id).await {
        Ok(Some(session)) => Json(session).into_response(),
        Ok(None) => not_found("Session"),
        Err(e) => internal_error(e),
    }
}

async fn close_session(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let pool = match enabled(&state).await {
        Ok(pool) => pool,
        Err(refusal) => return refusal,
    };
    match browser::close_session(pool, &id).await {
        Ok(Some(session)) => Json(session).into_response(),
        Ok(None) => not_found("Session"),
        Err(e) => internal_error(e),
    }
}

async fn session_stats(State(state): State<AppState>) -> Response {
    let pool = match enabled(&state).await {
        Ok(pool) => pool,
        Err(refusal) => return refusal,
    };
    match browser::session_stats(pool).await {
        Ok(stats) => Json(stats).into_response(),
        Err(e) => internal_error(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn an_unreadable_switch_is_an_error_and_not_a_setting() {
        let pool = sqlx::postgres::PgPoolOptions::new()
            .connect_lazy("postgres://127.0.0.1/none")
            .unwrap();
        pool.close().await;
        let state = AppState::new(crate::types::CoreConfig::default()).with_db(pool);
        let refusal = enabled(&state).await.unwrap_err();
        assert_eq!(refusal.status(), StatusCode::INTERNAL_SERVER_ERROR);
    }
}
