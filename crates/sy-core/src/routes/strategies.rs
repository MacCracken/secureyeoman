//! Reasoning strategy routes — mirrors the TS `soul/strategy-routes.ts`.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde::Deserialize;

use crate::db::strategies::{self, StrategyInput, StrategyRow};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/soul/strategies",
            get(list_strategies).post(create_strategy),
        )
        .route("/api/v1/soul/strategies/slug/{slug}", get(get_by_slug))
        .route(
            "/api/v1/soul/strategies/{id}",
            get(get_strategy)
                .put(update_strategy)
                .delete(delete_strategy),
        )
}

fn error(status: StatusCode, message: impl Into<String>) -> Response {
    (status, Json(serde_json::json!({ "error": message.into() }))).into_response()
}

fn no_database() -> Response {
    error(StatusCode::SERVICE_UNAVAILABLE, "Database not available")
}

fn not_found() -> Response {
    error(StatusCode::NOT_FOUND, "Strategy not found")
}

fn db_error(e: sqlx::Error) -> Response {
    if e.as_database_error()
        .is_some_and(sqlx::error::DatabaseError::is_unique_violation)
    {
        return error(
            StatusCode::CONFLICT,
            "A strategy with this slug already exists",
        );
    }
    tracing::error!(error = %e, "strategy query failed");
    error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
}

fn one(result: Result<Option<StrategyRow>, sqlx::Error>) -> Response {
    match result {
        Ok(Some(row)) => Json(row).into_response(),
        Ok(None) => not_found(),
        Err(e) => db_error(e),
    }
}

/// The answer to a write that matched no custom strategy: 403 for a built-in
/// one, 404 when there is none.
async fn not_writable(pool: &sqlx::PgPool, id: &str, verb: &str) -> Response {
    match strategies::get_strategy(pool, id).await {
        Ok(Some(_)) => error(
            StatusCode::FORBIDDEN,
            format!("Cannot {verb} built-in strategies"),
        ),
        Ok(None) => not_found(),
        Err(e) => db_error(e),
    }
}

#[derive(Deserialize)]
struct StrategyQuery {
    category: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

/// GET /api/v1/soul/strategies — `{ items, total }`, built-in ones first.
async fn list_strategies(
    State(state): State<AppState>,
    Query(q): Query<StrategyQuery>,
) -> Response {
    let Some(pool) = state.db() else {
        return no_database();
    };
    let limit = q.limit.unwrap_or(50).clamp(1, 100);
    let offset = q.offset.unwrap_or(0).max(0);
    match strategies::list_strategies(pool, q.category.as_deref(), limit, offset).await {
        Ok((items, total)) => {
            Json(serde_json::json!({ "items": items, "total": total })).into_response()
        }
        Err(e) => db_error(e),
    }
}

/// GET /api/v1/soul/strategies/{id} — the strategy.
async fn get_strategy(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return no_database();
    };
    one(strategies::get_strategy(pool, &id).await)
}

/// GET /api/v1/soul/strategies/slug/{slug} — the strategy.
async fn get_by_slug(State(state): State<AppState>, Path(slug): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return no_database();
    };
    one(strategies::get_strategy_by_slug(pool, &slug).await)
}

/// POST /api/v1/soul/strategies — `201` with the custom strategy.
async fn create_strategy(
    State(state): State<AppState>,
    Json(input): Json<StrategyInput>,
) -> Response {
    if let Err(message) = input.validate(true) {
        return error(StatusCode::BAD_REQUEST, message);
    }
    let Some(pool) = state.db() else {
        return no_database();
    };
    match strategies::create_strategy(pool, &uuid::Uuid::now_v7().to_string(), &input).await {
        Ok(row) => (StatusCode::CREATED, Json(row)).into_response(),
        Err(e) => db_error(e),
    }
}

/// PUT /api/v1/soul/strategies/{id} — the changed strategy.
async fn update_strategy(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(input): Json<StrategyInput>,
) -> Response {
    if let Err(message) = input.validate(false) {
        return error(StatusCode::BAD_REQUEST, message);
    }
    let Some(pool) = state.db() else {
        return no_database();
    };
    match strategies::update_strategy(pool, &id, &input).await {
        Ok(Some(row)) => Json(row).into_response(),
        Ok(None) => not_writable(pool, &id, "modify").await,
        Err(e) => db_error(e),
    }
}

/// DELETE /api/v1/soul/strategies/{id} — `204`.
async fn delete_strategy(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return no_database();
    };
    match strategies::delete_strategy(pool, &id).await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => not_writable(pool, &id, "delete").await,
        Err(e) => db_error(e),
    }
}
