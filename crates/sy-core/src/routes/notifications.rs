//! Notification routes — the in-app notification list (TS
//! `notification-routes.ts`).

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;

use crate::db::notifications;
use crate::routes::Page;
use crate::routes::respond::{db_unavailable, error, internal_error};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/notifications", get(list_notifications))
        .route("/api/v1/notifications/count", get(count_unread))
        .route(
            "/api/v1/notifications/{id}",
            get(get_notification).delete(delete_notification),
        )
        .route("/api/v1/notifications/{id}/read", post(mark_read))
        .route("/api/v1/notifications/read-all", post(mark_all_read))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NotificationQuery {
    unread_only: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

/// GET /api/v1/notifications — newest first; `{ notifications, total,
/// unreadCount }`, where `total` counts what the filter matches.
async fn list_notifications(
    State(state): State<AppState>,
    Query(q): Query<NotificationQuery>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let unread_only = matches!(q.unread_only.as_deref(), Some("true" | "1"));
    let page = Page {
        limit: q.limit,
        offset: q.offset,
    };
    let listed =
        notifications::list_notifications(pool, unread_only, page.limit(50), page.offset());
    match tokio::try_join!(listed, notifications::count_unread(pool)) {
        Ok(((rows, total), unread)) => Json(serde_json::json!({
            "notifications": rows,
            "total": total,
            "unreadCount": unread,
        }))
        .into_response(),
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/notifications/count — `{ unreadCount }`.
async fn count_unread(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match notifications::count_unread(pool).await {
        Ok(count) => Json(serde_json::json!({ "unreadCount": count })).into_response(),
        Err(e) => internal_error(e),
    }
}

async fn get_notification(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match notifications::get_notification(pool, &id).await {
        Ok(Some(row)) => Json(row).into_response(),
        Ok(None) => error(StatusCode::NOT_FOUND, "Notification not found"),
        Err(e) => internal_error(e),
    }
}

/// POST /api/v1/notifications/{id}/read — `{ ok: true }`.
async fn mark_read(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match notifications::mark_read(pool, &id).await {
        Ok(true) => Json(serde_json::json!({ "ok": true })).into_response(),
        Ok(false) => error(
            StatusCode::NOT_FOUND,
            "Notification not found or already read",
        ),
        Err(e) => internal_error(e),
    }
}

/// POST /api/v1/notifications/read-all — `{ updated }`.
async fn mark_all_read(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match notifications::mark_all_read(pool).await {
        Ok(count) => Json(serde_json::json!({ "updated": count })).into_response(),
        Err(e) => internal_error(e),
    }
}

/// DELETE /api/v1/notifications/{id} — `{ ok: true }`.
async fn delete_notification(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match notifications::delete_notification(pool, &id).await {
        Ok(true) => Json(serde_json::json!({ "ok": true })).into_response(),
        Ok(false) => error(StatusCode::NOT_FOUND, "Notification not found"),
        Err(e) => internal_error(e),
    }
}
