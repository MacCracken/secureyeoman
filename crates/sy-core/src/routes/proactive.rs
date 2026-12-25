//! Proactive automation routes (TS `proactive-routes.ts`): the stored
//! triggers, suggestions and heartbeat log. sy-core has no scheduler or
//! action executor, so what would need one — creating, enabling or testing a
//! trigger, approving a suggestion — answers 501.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde::Deserialize;

use crate::db::proactive::{self, TriggerFilter};
use crate::routes::Page;
use crate::routes::respond::{db_unavailable, error, internal_error, not_implemented};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/proactive/heartbeat/log", get(list_logs))
        .route("/api/v1/proactive/status", get(status))
        .route("/api/v1/proactive/suggestions", get(list_suggestions))
        .route(
            "/api/v1/proactive/suggestions/expired",
            delete(clear_expired_suggestions),
        )
        .route(
            "/api/v1/proactive/suggestions/{id}/approve",
            post(approve_suggestion),
        )
        .route(
            "/api/v1/proactive/suggestions/{id}/dismiss",
            post(dismiss_suggestion),
        )
        .route(
            "/api/v1/proactive/triggers",
            get(list_triggers).post(create_trigger),
        )
        .route(
            "/api/v1/proactive/triggers/builtin",
            get(list_builtin_triggers),
        )
        .route(
            "/api/v1/proactive/triggers/{id}",
            get(get_trigger).delete(delete_trigger),
        )
        .route(
            "/api/v1/proactive/triggers/{id}/enable",
            post(enable_trigger),
        )
        .route(
            "/api/v1/proactive/triggers/{id}/disable",
            post(disable_trigger),
        )
        .route("/api/v1/proactive/triggers/{id}/test", post(test_trigger))
        .route("/api/v1/proactive/patterns", get(list_patterns))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LogQuery {
    check_name: Option<String>,
    status: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

/// GET /api/v1/proactive/heartbeat/log — newest first; `{ entries, total }`.
async fn list_logs(State(state): State<AppState>, Query(q): Query<LogQuery>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let page = Page {
        limit: q.limit,
        offset: q.offset,
    };
    match proactive::list_heartbeat_logs(
        pool,
        q.check_name.as_deref(),
        q.status.as_deref(),
        page.limit(20),
        page.offset(),
    )
    .await
    {
        Ok((entries, total)) => {
            Json(serde_json::json!({ "entries": entries, "total": total })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/proactive/status — what is stored; nothing runs it here.
async fn status(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let counts = match proactive::count_triggers(pool).await {
        Ok(counts) => counts,
        Err(e) => return internal_error(e),
    };
    let pending = match proactive::list_suggestions(pool, Some("pending"), None, 0, 0).await {
        Ok((_, pending)) => pending,
        Err(e) => return internal_error(e),
    };
    let mut by_type = serde_json::json!({
        "schedule": 0, "event": 0, "pattern": 0, "webhook": 0, "llm": 0,
    });
    for (kind, total, _) in &counts {
        by_type[kind] = (*total).into();
    }
    Json(serde_json::json!({
        "initialized": false,
        "enabled": false,
        "triggers": {
            "total": counts.iter().map(|(_, total, _)| total).sum::<i64>(),
            "enabled": counts.iter().map(|(_, _, enabled)| enabled).sum::<i64>(),
            "byType": by_type,
        },
        "suggestions": { "pending": pending },
        "patterns": { "detected": 0 },
    }))
    .into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SuggestionQuery {
    status: Option<String>,
    trigger_id: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

/// GET /api/v1/proactive/suggestions — newest first; `{ suggestions, total }`.
async fn list_suggestions(
    State(state): State<AppState>,
    Query(q): Query<SuggestionQuery>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let page = Page {
        limit: q.limit,
        offset: q.offset,
    };
    match proactive::list_suggestions(
        pool,
        q.status.as_deref(),
        q.trigger_id.as_deref(),
        page.limit(20),
        page.offset(),
    )
    .await
    {
        Ok((suggestions, total)) => {
            Json(serde_json::json!({ "suggestions": suggestions, "total": total })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

async fn approve_suggestion() -> Response {
    not_implemented(
        "The suggestion cannot be approved: this server has no executor for its action yet",
    )
}

/// POST /api/v1/proactive/suggestions/{id}/dismiss — `{ success }`: false
/// when there is no such suggestion or it is no longer pending.
async fn dismiss_suggestion(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match proactive::dismiss_suggestion(pool, &id).await {
        Ok(success) => Json(serde_json::json!({ "success": success })).into_response(),
        Err(e) => internal_error(e),
    }
}

/// DELETE /api/v1/proactive/suggestions/expired — `{ deleted }`.
async fn clear_expired_suggestions(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match proactive::delete_expired_suggestions(pool).await {
        Ok(deleted) => Json(serde_json::json!({ "deleted": deleted })).into_response(),
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
struct TriggerQuery {
    r#type: Option<String>,
    enabled: Option<bool>,
    limit: Option<i64>,
    offset: Option<i64>,
}

/// GET /api/v1/proactive/triggers — oldest first; `{ triggers, total }`.
async fn list_triggers(State(state): State<AppState>, Query(q): Query<TriggerQuery>) -> Response {
    let filter = TriggerFilter {
        r#type: q.r#type.as_deref(),
        enabled: q.enabled,
        builtin: None,
    };
    let page = Page {
        limit: q.limit,
        offset: q.offset,
    };
    respond_with_triggers(&state, &filter, page).await
}

/// GET /api/v1/proactive/triggers/builtin — the built-in triggers this
/// database has, with whether they are enabled.
async fn list_builtin_triggers(State(state): State<AppState>) -> Response {
    let filter = TriggerFilter {
        builtin: Some(true),
        ..TriggerFilter::default()
    };
    respond_with_triggers(&state, &filter, Page::default()).await
}

async fn respond_with_triggers(
    state: &AppState,
    filter: &TriggerFilter<'_>,
    page: Page,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match proactive::list_triggers(pool, filter, page.limit(20), page.offset()).await {
        Ok((triggers, total)) => {
            Json(serde_json::json!({ "triggers": triggers, "total": total })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

fn trigger_not_found() -> Response {
    error(StatusCode::NOT_FOUND, "Trigger not found")
}

async fn get_trigger(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match proactive::get_trigger(pool, &id).await {
        Ok(Some(trigger)) => Json(trigger).into_response(),
        Ok(None) => trigger_not_found(),
        Err(e) => internal_error(e),
    }
}

async fn delete_trigger(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match proactive::delete_trigger(pool, &id).await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => trigger_not_found(),
        Err(e) => internal_error(e),
    }
}

/// POST /api/v1/proactive/triggers/{id}/disable — the trigger, bare.
async fn disable_trigger(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match proactive::disable_trigger(pool, &id).await {
        Ok(Some(trigger)) => Json(trigger).into_response(),
        Ok(None) => trigger_not_found(),
        Err(e) => internal_error(e),
    }
}

async fn create_trigger() -> Response {
    not_implemented("Triggers cannot be created: this server does not run them yet")
}

async fn enable_trigger() -> Response {
    not_implemented("Triggers cannot be enabled: this server does not run them yet")
}

async fn test_trigger() -> Response {
    not_implemented("Triggers cannot be tested: this server has no executor for their actions yet")
}

/// GET /api/v1/proactive/patterns — `{ patterns }`; none, because nothing
/// records the interactions to learn them from.
async fn list_patterns() -> Response {
    Json(serde_json::json!({ "patterns": [] })).into_response()
}
