//! Task routes — the task history: listing, relabelling and deleting. Running
//! a task needs the TS task executor, which is not ported.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde::Deserialize;

use crate::db::tasks::{self, TaskFilter};
use crate::routes::Page;
use crate::routes::respond::{db_unavailable, error, internal_error, not_implemented};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/tasks", get(list_tasks).post(create_task))
        .route(
            "/api/v1/tasks/{id}",
            get(get_task).put(update_task).delete(delete_task),
        )
}

/// sy-core serves one tenant.
const TENANT: &str = "default";

fn not_found() -> Response {
    error(StatusCode::NOT_FOUND, "Task not found")
}

#[derive(Deserialize)]
struct TaskQuery {
    status: Option<String>,
    r#type: Option<String>,
    from: Option<String>,
    to: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

/// A time bound: Unix ms, or an ISO date (midnight UTC) or date-time.
fn parse_time(value: &str) -> Option<i64> {
    if let Ok(ms) = value.parse() {
        return Some(ms);
    }
    if let Ok(at) = chrono::DateTime::parse_from_rfc3339(value) {
        return Some(at.timestamp_millis());
    }
    value
        .parse::<chrono::NaiveDateTime>()
        .ok()
        .or_else(|| {
            value
                .parse::<chrono::NaiveDate>()
                .ok()?
                .and_hms_opt(0, 0, 0)
        })
        .map(|at| at.and_utc().timestamp_millis())
}

/// GET /api/v1/tasks — newest first; `{ tasks, total }`. A page holds at most
/// 100: exports read on with `offset`.
async fn list_tasks(State(state): State<AppState>, Query(q): Query<TaskQuery>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let given = |value: &Option<String>| value.clone().filter(|v| !v.is_empty());
    let mut bounds = [None, None];
    for (bound, (name, value)) in bounds.iter_mut().zip([("from", &q.from), ("to", &q.to)]) {
        if let Some(value) = given(value) {
            *bound = parse_time(&value);
            if bound.is_none() {
                return error(
                    StatusCode::BAD_REQUEST,
                    format!("{name} must be Unix milliseconds or an ISO date"),
                );
            }
        }
    }
    let (status, kind) = (given(&q.status), given(&q.r#type));
    let filter = TaskFilter {
        status: status.as_deref(),
        r#type: kind.as_deref(),
        from: bounds[0],
        to: bounds[1],
    };
    let page = Page {
        limit: q.limit,
        offset: q.offset,
    };
    match tasks::list_tasks(pool, TENANT, &filter, page.limit(50), page.offset()).await {
        Ok((tasks, total)) => {
            Json(serde_json::json!({ "tasks": tasks, "total": total })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

async fn get_task(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match tasks::get_task(pool, &id, TENANT).await {
        Ok(Some(task)) => Json(task).into_response(),
        Ok(None) => not_found(),
        Err(e) => internal_error(e),
    }
}

/// POST /api/v1/tasks — 501: a stored task would stay pending for ever.
async fn create_task() -> Response {
    not_implemented("Tasks cannot be started: this server has no task executor")
}

#[derive(Deserialize)]
struct TaskUpdate {
    name: Option<String>,
    r#type: Option<String>,
    description: Option<String>,
}

/// PUT /api/v1/tasks/{id} — partial update of the labels; the updated task.
async fn update_task(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<TaskUpdate>,
) -> Response {
    for (field, value) in [("name", &body.name), ("type", &body.r#type)] {
        if value.as_deref().is_some_and(|v| v.trim().is_empty()) {
            return error(
                StatusCode::BAD_REQUEST,
                format!("{field} must not be empty"),
            );
        }
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match tasks::update_task(
        pool,
        &id,
        TENANT,
        body.name.as_deref(),
        body.r#type.as_deref(),
        body.description.as_deref(),
    )
    .await
    {
        Ok(Some(task)) => Json(task).into_response(),
        Ok(None) => not_found(),
        Err(e) => internal_error(e),
    }
}

/// DELETE /api/v1/tasks/{id} — `{ success: true }`, or 404.
async fn delete_task(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match tasks::delete_task(pool, &id, TENANT).await {
        Ok(true) => Json(serde_json::json!({ "success": true })).into_response(),
        Ok(false) => not_found(),
        Err(e) => internal_error(e),
    }
}

#[cfg(test)]
mod tests {
    use super::parse_time;

    #[test]
    fn time_bounds_are_ms_or_iso() {
        assert_eq!(parse_time("1700000000000"), Some(1_700_000_000_000));
        assert_eq!(parse_time("2023-11-14"), Some(1_699_920_000_000));
        assert_eq!(parse_time("2023-11-14T00:00:01Z"), Some(1_699_920_001_000));
        assert_eq!(
            parse_time("2023-11-14T01:00:00+01:00"),
            Some(1_699_920_000_000)
        );
        assert_eq!(parse_time("2023-11-14T00:00:01"), Some(1_699_920_001_000));
        assert_eq!(parse_time("yesterday"), None);
    }
}
