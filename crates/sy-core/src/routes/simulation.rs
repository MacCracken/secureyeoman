//! Simulation routes — what the simulation page shows about a personality.
//!
//! The TS gateway drove simulations with a tick engine. sy-core has none: what
//! that engine stored can be read and removed, but nothing makes it move, so
//! starting, resuming and advancing answer 501.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Serialize;
use serde_json::json;

use crate::db::simulation;
use crate::routes::Page;
use crate::routes::respond::{db_unavailable, internal_error, not_found, not_implemented};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/simulation/tick/{personalityId}",
            get(get_tick).post(no_engine).delete(delete_tick),
        )
        .route(
            "/api/v1/simulation/tick/{personalityId}/pause",
            post(pause_tick),
        )
        .route(
            "/api/v1/simulation/tick/{personalityId}/resume",
            post(no_engine),
        )
        .route(
            "/api/v1/simulation/tick/{personalityId}/advance",
            post(no_engine),
        )
        .route(
            "/api/v1/simulation/spatial/{personalityId}/entities",
            get(list_entities),
        )
        .route(
            "/api/v1/simulation/spatial/{personalityId}/zones",
            get(list_zones),
        )
        .route(
            "/api/v1/simulation/relationships/{personalityId}",
            get(list_relationships),
        )
        .route(
            "/api/v1/simulation/groups/{personalityId}",
            get(list_groups),
        )
}

async fn no_engine() -> Response {
    not_implemented("sy-core has no simulation tick engine yet")
}

/// GET /simulation/tick/{personalityId}. Without an engine a stored simulation
/// stands still, whatever its row says, so it reads as paused.
async fn get_tick(State(state): State<AppState>, Path(personality_id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match simulation::get_tick_config(pool, &personality_id).await {
        Ok(Some(mut config)) => {
            config.paused = true;
            Json(config).into_response()
        }
        Ok(None) => not_found("Tick config"),
        Err(e) => internal_error(e),
    }
}

async fn pause_tick(State(state): State<AppState>, Path(personality_id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match simulation::pause_tick(pool, &personality_id).await {
        Ok(Some(config)) => Json(config).into_response(),
        Ok(None) => not_found("Tick config"),
        Err(e) => internal_error(e),
    }
}

async fn delete_tick(
    State(state): State<AppState>,
    Path(personality_id): Path<String>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match simulation::delete_tick_config(pool, &personality_id).await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => not_found("Tick config"),
        Err(e) => internal_error(e),
    }
}

async fn list_entities(
    State(state): State<AppState>,
    Path(personality_id): Path<String>,
    Query(page): Query<Page>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    items(simulation::list_entities(pool, &personality_id, page.limit(100)).await)
}

async fn list_zones(
    State(state): State<AppState>,
    Path(personality_id): Path<String>,
    Query(page): Query<Page>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    items(simulation::list_zones(pool, &personality_id, page.limit(100)).await)
}

async fn list_relationships(
    State(state): State<AppState>,
    Path(personality_id): Path<String>,
    Query(page): Query<Page>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    items(simulation::list_relationships(pool, &personality_id, page.limit(100)).await)
}

async fn list_groups(
    State(state): State<AppState>,
    Path(personality_id): Path<String>,
    Query(page): Query<Page>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    items(simulation::list_groups(pool, &personality_id, page.limit(100)).await)
}

fn items<T: Serialize>(result: Result<Vec<T>, sqlx::Error>) -> Response {
    match result {
        Ok(items) => Json(json!({ "items": items })).into_response(),
        Err(e) => internal_error(e),
    }
}
