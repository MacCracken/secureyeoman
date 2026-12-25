//! Backup routes — the recorded backups. sy-core cannot take, restore or
//! stream a dump, and says so (501) instead of recording one that never runs.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;

use super::not_implemented;
use crate::db::backup;
use crate::state::AppState;

/// `/admin/backups` is the path clients use; the longer one came with the port.
const BASES: [&str; 2] = ["/api/v1/admin/backups", "/api/v1/admin/backup/backups"];

pub fn router() -> Router<AppState> {
    BASES.iter().fold(Router::new(), |router, base| {
        router
            .route(base, get(list_backups).post(create_backup))
            .route(
                &format!("{base}/{{id}}"),
                get(get_backup).delete(delete_backup),
            )
            .route(&format!("{base}/{{id}}/restore"), post(restore_backup))
            .route(&format!("{base}/{{id}}/download"), get(download_backup))
    })
}

#[derive(Deserialize)]
struct ListQuery {
    #[serde(default = "default_limit")]
    limit: i64,
    #[serde(default)]
    offset: i64,
}

fn default_limit() -> i64 {
    50
}

fn error(status: StatusCode, message: impl Into<String>) -> Response {
    (status, Json(serde_json::json!({ "error": message.into() }))).into_response()
}

fn db_unavailable() -> Response {
    error(StatusCode::SERVICE_UNAVAILABLE, "Database not available")
}

fn internal_error(e: impl std::fmt::Display) -> Response {
    tracing::error!(error = %e, "backup request failed");
    error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
}

fn backup_not_found() -> Response {
    error(StatusCode::NOT_FOUND, "Backup not found")
}

async fn list_backups(State(state): State<AppState>, Query(q): Query<ListQuery>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let (limit, offset) = (q.limit.clamp(1, 200), q.offset.max(0));
    let listed = tokio::try_join!(
        backup::list_backups(pool, limit, offset),
        backup::count_backups(pool)
    );
    match listed {
        Ok((backups, total)) => Json(serde_json::json!({
            "backups": backups,
            "total": total,
            "limit": limit,
            "offset": offset,
        }))
        .into_response(),
        Err(e) => internal_error(e),
    }
}

async fn get_backup(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match backup::get_backup(pool, &id).await {
        Ok(Some(backup)) => Json(serde_json::json!({ "backup": backup })).into_response(),
        Ok(None) => backup_not_found(),
        Err(e) => internal_error(e),
    }
}

async fn create_backup() -> Response {
    not_implemented("Taking a backup")
}

async fn restore_backup() -> Response {
    not_implemented("Restoring a backup")
}

async fn download_backup() -> Response {
    not_implemented("Downloading a backup")
}

/// DELETE — the dump file, if the backup has one, and then the record: the
/// other way round, a file that cannot be removed would be left unlisted.
async fn delete_backup(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let backup = match backup::get_backup(pool, &id).await {
        Ok(Some(backup)) => backup,
        Ok(None) => return backup_not_found(),
        Err(e) => return internal_error(e),
    };
    if let Some(path) = &backup.file_path
        && let Err(e) = tokio::fs::remove_file(path).await
        && e.kind() != std::io::ErrorKind::NotFound
    {
        return internal_error(e);
    }
    match backup::delete_backup(pool, &id).await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => backup_not_found(),
        Err(e) => internal_error(e),
    }
}
