//! Chaos engineering routes — experiments and the results of past runs (TS
//! `chaos-routes.ts`). sy-core has no fault injector, so none can be run.

use std::collections::HashSet;

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use serde::Deserialize;

use crate::auth::middleware::AuthContext;
use crate::db::chaos::{self, NewExperiment};
use crate::routes::respond::{
    bad_request, db_unavailable, error, internal_error, not_found, not_implemented,
};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/chaos/experiments",
            get(list_experiments).post(create_experiment),
        )
        .route(
            "/api/v1/chaos/experiments/{id}",
            get(get_experiment).delete(delete_experiment),
        )
        .route("/api/v1/chaos/experiments/{id}/run", post(no_injector))
        .route("/api/v1/chaos/experiments/{id}/schedule", post(no_injector))
        .route(
            "/api/v1/chaos/experiments/{id}/abort",
            post(abort_experiment),
        )
        .route(
            "/api/v1/chaos/experiments/{id}/results",
            get(get_experiment_results),
        )
        .route("/api/v1/chaos/status", get(chaos_status))
}

const FAULT_TYPES: &[&str] = &[
    "latency",
    "error",
    "timeout",
    "resource_exhaustion",
    "dependency_failure",
    "data_corruption",
    "circuit_breaker_trip",
    "rate_limit",
];

const TARGET_TYPES: &[&str] = &[
    "workflow_step",
    "ai_provider",
    "integration",
    "brain_storage",
    "external_api",
    "circuit_breaker",
    "message_router",
];

#[derive(Deserialize)]
struct ListQuery {
    status: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

/// GET /api/v1/chaos/experiments — newest first; `{ items, total }`.
async fn list_experiments(State(state): State<AppState>, Query(q): Query<ListQuery>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let limit = q.limit.filter(|l| *l >= 1).unwrap_or(50).min(200);
    let offset = q.offset.unwrap_or(0).max(0);
    match chaos::list_experiments(pool, q.status.as_deref(), limit, offset).await {
        Ok((items, total)) => {
            Json(serde_json::json!({ "items": items, "total": total })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

/// What is wrong with a new experiment, if anything.
fn invalid(experiment: &NewExperiment) -> Option<String> {
    if experiment.name.trim().is_empty() || experiment.name.chars().count() > 200 {
        return Some("name must have 1 to 200 characters".into());
    }
    if experiment.rules.is_empty() {
        return Some("Experiment must have at least one fault rule".into());
    }
    if experiment.duration_ms < 1000 {
        return Some("durationMs must be at least 1000".into());
    }
    let mut ids = HashSet::new();
    for rule in &experiment.rules {
        if !ids.insert(&rule.id) {
            return Some(format!("Duplicate rule ID: {}", rule.id));
        }
        if !TARGET_TYPES.contains(&rule.target_type.as_str()) {
            return Some(format!(
                "targetType must be one of: {}",
                TARGET_TYPES.join(", ")
            ));
        }
        if !rule.fault["type"]
            .as_str()
            .is_some_and(|fault| FAULT_TYPES.contains(&fault))
        {
            return Some(format!(
                "fault.type must be one of: {}",
                FAULT_TYPES.join(", ")
            ));
        }
        if !(0.0..=1.0).contains(&rule.probability) {
            return Some("probability must be between 0 and 1".into());
        }
    }
    None
}

/// POST /api/v1/chaos/experiments — 201 with the draft.
async fn create_experiment(
    State(state): State<AppState>,
    auth: Option<Extension<AuthContext>>,
    Json(body): Json<NewExperiment>,
) -> Response {
    if let Some(why) = invalid(&body) {
        return bad_request(why);
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let created_by = auth.map_or_else(|| "system".into(), |Extension(auth)| auth.user_id);
    match chaos::create_experiment(pool, &body, &created_by).await {
        Ok(experiment) => (StatusCode::CREATED, Json(experiment)).into_response(),
        Err(e) => internal_error(e),
    }
}

async fn get_experiment(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match chaos::get_experiment(pool, &id).await {
        Ok(Some(experiment)) => Json(experiment).into_response(),
        Ok(None) => not_found("Experiment"),
        Err(e) => internal_error(e),
    }
}

async fn delete_experiment(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match chaos::delete_experiment(pool, &id).await {
        Ok(true) => Json(serde_json::json!({ "ok": true })).into_response(),
        Ok(false) => not_found("Experiment"),
        Err(e) => internal_error(e),
    }
}

async fn no_injector() -> Response {
    not_implemented("Experiments cannot be run or scheduled: sy-core has no fault injector yet")
}

/// Nothing can be running, whatever a row the TypeScript gateway left says.
async fn abort_experiment() -> Response {
    error(StatusCode::NOT_FOUND, "Experiment not running")
}

/// GET /api/v1/chaos/experiments/{id}/results — `{ items, total }`.
async fn get_experiment_results(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match chaos::list_results(pool, &id).await {
        Ok(rows) => Json(serde_json::json!({ "total": rows.len(), "items": rows })).into_response(),
        Err(e) => internal_error(e),
    }
}

async fn chaos_status() -> Response {
    Json(serde_json::json!({ "runningExperiments": 0, "enabled": false })).into_response()
}
