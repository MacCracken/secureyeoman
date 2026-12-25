//! Agent evaluation routes (TS `agent-eval-routes`): scenarios, suites and
//! the results of past runs. This server has no evaluation runner.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};

use crate::db::eval::{self, NewSuite, ScenarioInput};
use crate::routes::respond::{db_unavailable, error, internal_error, not_implemented};
use crate::state::AppState;

const TENANT: &str = "default";

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/eval/scenarios",
            get(list_scenarios).post(create_scenario),
        )
        .route(
            "/api/v1/eval/scenarios/{id}",
            get(get_scenario)
                .put(update_scenario)
                .delete(delete_scenario),
        )
        .route("/api/v1/eval/scenarios/{id}/run", post(no_runner))
        .route("/api/v1/eval/suites", get(list_suites).post(create_suite))
        .route(
            "/api/v1/eval/suites/{id}",
            get(get_suite).delete(delete_suite),
        )
        .route("/api/v1/eval/suites/{id}/run", post(no_runner))
        .route("/api/v1/eval/runs", get(list_runs))
        .route("/api/v1/eval/runs/{id}", get(get_run))
}

async fn no_runner() -> Response {
    not_implemented("This server has no evaluation runner: scenarios and suites cannot be run")
}

fn bad_request(message: &str) -> Response {
    error(StatusCode::BAD_REQUEST, message)
}

/// `{ items, total }`
fn page<T: Serialize>(result: Result<(Vec<T>, i64), sqlx::Error>) -> Response {
    match result {
        Ok((items, total)) => {
            Json(serde_json::json!({ "items": items, "total": total })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

fn found<T: Serialize>(row: Result<Option<T>, sqlx::Error>, missing: &str) -> Response {
    match row {
        Ok(Some(row)) => Json(row).into_response(),
        Ok(None) => error(StatusCode::NOT_FOUND, missing),
        Err(e) => internal_error(e),
    }
}

/// 201, or 409 if the client's id is taken.
fn created<T: Serialize>(row: Result<T, sqlx::Error>, taken: &str) -> Response {
    match row {
        Ok(row) => (StatusCode::CREATED, Json(row)).into_response(),
        Err(sqlx::Error::Database(e)) if e.is_unique_violation() => {
            error(StatusCode::CONFLICT, taken)
        }
        Err(e) => internal_error(e),
    }
}

fn deleted(result: Result<bool, sqlx::Error>, missing: &str) -> Response {
    match result {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => error(StatusCode::NOT_FOUND, missing),
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListQuery {
    category: Option<String>,
    suite_id: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

impl ListQuery {
    fn limit(&self, default: i64, max: i64) -> i64 {
        self.limit.filter(|l| *l >= 1).unwrap_or(default).min(max)
    }

    fn offset(&self) -> i64 {
        self.offset.unwrap_or(0).max(0)
    }
}

// ── Scenarios ───────────────────────────────────────────────────────────

fn blank(text: &Option<String>) -> bool {
    text.as_deref().is_some_and(|t| t.trim().is_empty())
}

fn check_scenario(input: &ScenarioInput) -> Result<(), &'static str> {
    if blank(&input.id) || blank(&input.name) || blank(&input.input) {
        return Err("id, name and input must not be empty");
    }
    if input.max_duration_ms.is_some_and(|ms| ms < 1)
        || input.max_tokens.flatten().is_some_and(|n| n < 1)
    {
        return Err("maxDurationMs and maxTokens must be positive");
    }
    Ok(())
}

async fn list_scenarios(State(state): State<AppState>, Query(q): Query<ListQuery>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let category = q.category.as_deref();
    page(eval::list_scenarios(pool, TENANT, category, q.limit(100, 500), q.offset()).await)
}

async fn get_scenario(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    found(
        eval::get_scenario(pool, TENANT, &id).await,
        "Scenario not found",
    )
}

/// POST /api/v1/eval/scenarios — the client chooses the id.
async fn create_scenario(
    State(state): State<AppState>,
    Json(new): Json<ScenarioInput>,
) -> Response {
    if new.id.is_none() || new.name.is_none() || new.input.is_none() {
        return bad_request("id, name and input are required");
    }
    if let Err(message) = check_scenario(&new) {
        return bad_request(message);
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    created(
        eval::create_scenario(pool, TENANT, &new).await,
        "A scenario with this id already exists",
    )
}

/// PUT /api/v1/eval/scenarios/{id} — changes the fields it is given.
async fn update_scenario(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(patch): Json<ScenarioInput>,
) -> Response {
    if let Err(message) = check_scenario(&patch) {
        return bad_request(message);
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    found(
        eval::update_scenario(pool, TENANT, &id, &patch).await,
        "Scenario not found",
    )
}

async fn delete_scenario(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    deleted(
        eval::delete_scenario(pool, TENANT, &id).await,
        "Scenario not found",
    )
}

// ── Suites ──────────────────────────────────────────────────────────────

async fn list_suites(State(state): State<AppState>, Query(q): Query<ListQuery>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    page(eval::list_suites(pool, TENANT, q.limit(100, 500), q.offset()).await)
}

async fn get_suite(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    found(eval::get_suite(pool, TENANT, &id).await, "Suite not found")
}

/// POST /api/v1/eval/suites — the client chooses the id.
async fn create_suite(State(state): State<AppState>, Json(new): Json<NewSuite>) -> Response {
    if new.id.trim().is_empty() || new.name.trim().is_empty() {
        return bad_request("id and name must not be empty");
    }
    if new.concurrency.is_some_and(|n| !(1..=20).contains(&n)) {
        return bad_request("concurrency must be 1 to 20");
    }
    if new.max_cost_usd.is_some_and(|usd| usd <= 0.0) {
        return bad_request("maxCostUsd must be positive");
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    created(
        eval::create_suite(pool, TENANT, &new).await,
        "A suite with this id already exists",
    )
}

async fn delete_suite(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    deleted(
        eval::delete_suite(pool, TENANT, &id).await,
        "Suite not found",
    )
}

// ── Past runs ───────────────────────────────────────────────────────────

async fn list_runs(State(state): State<AppState>, Query(q): Query<ListQuery>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let suite_id = q.suite_id.as_deref();
    page(eval::list_suite_runs(pool, TENANT, suite_id, q.limit(50, 200), q.offset()).await)
}

async fn get_run(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    found(
        eval::get_suite_run(pool, TENANT, &id).await,
        "Suite run not found",
    )
}
