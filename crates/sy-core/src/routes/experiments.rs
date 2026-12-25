//! Experiment routes — A/B test CRUD and lifecycle.

use std::collections::BTreeSet;

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::db::experiments;
use crate::routes::Page;
use crate::routes::respond::{bad_request, db_unavailable, internal_error, not_found};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/experiments",
            get(list_experiments).post(create_experiment),
        )
        .route(
            "/api/v1/experiments/{id}",
            get(get_experiment).delete(delete_experiment),
        )
        .route("/api/v1/experiments/{id}/start", post(start_experiment))
        .route("/api/v1/experiments/{id}/stop", post(stop_experiment))
}

async fn list_experiments(State(state): State<AppState>, Query(page): Query<Page>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match experiments::list_experiments(pool, page.limit(50), page.offset()).await {
        Ok((experiments, total)) => {
            Json(json!({ "experiments": experiments, "total": total })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
struct CreateExperimentRequest {
    name: String,
    #[serde(default)]
    description: String,
    variants: Vec<Variant>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Variant {
    /// The dashboard leaves the ids to the server.
    #[serde(default = "new_id")]
    id: String,
    name: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    config: Map<String, Value>,
    #[serde(default = "even_split")]
    traffic_percent: f64,
}

fn new_id() -> String {
    uuid::Uuid::now_v7().to_string()
}

fn even_split() -> f64 {
    50.0
}

impl CreateExperimentRequest {
    fn problem(&self) -> Option<&'static str> {
        let named = |name: &str| (1..=200).contains(&name.chars().count());
        let ids: BTreeSet<&str> = self.variants.iter().map(|v| v.id.as_str()).collect();
        if !named(&self.name) {
            Some("name must have 1 to 200 characters")
        } else if self.description.chars().count() > 2000 {
            Some("description must have at most 2000 characters")
        } else if self.variants.len() < 2 {
            Some("an experiment needs at least two variants")
        } else if !self.variants.iter().all(|v| named(&v.name)) {
            Some("every variant needs a name of 1 to 200 characters")
        } else if !self
            .variants
            .iter()
            .all(|v| (0.0..=100.0).contains(&v.traffic_percent))
        {
            Some("trafficPercent must be between 0 and 100")
        } else if ids.contains("") || ids.len() < self.variants.len() {
            Some("variant ids must be unique and not empty")
        } else {
            None
        }
    }
}

async fn create_experiment(
    State(state): State<AppState>,
    Json(body): Json<CreateExperimentRequest>,
) -> Response {
    if let Some(problem) = body.problem() {
        return bad_request(problem);
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match experiments::create_experiment(
        pool,
        &new_id(),
        &body.name,
        &body.description,
        &json!(body.variants),
    )
    .await
    {
        Ok(experiment) => (
            StatusCode::CREATED,
            Json(json!({ "experiment": experiment })),
        )
            .into_response(),
        Err(e) => internal_error(e),
    }
}

async fn get_experiment(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    found(experiments::get_experiment(pool, &id).await)
}

async fn start_experiment(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match experiments::start_experiment(pool, &id).await {
        Ok(()) => found(experiments::get_experiment(pool, &id).await),
        Err(e) => internal_error(e),
    }
}

async fn stop_experiment(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match experiments::stop_experiment(pool, &id).await {
        Ok(()) => found(experiments::get_experiment(pool, &id).await),
        Err(e) => internal_error(e),
    }
}

fn found(result: Result<Option<experiments::ExperimentRow>, sqlx::Error>) -> Response {
    match result {
        Ok(Some(experiment)) => Json(json!({ "experiment": experiment })).into_response(),
        Ok(None) => not_found("Experiment"),
        Err(e) => internal_error(e),
    }
}

async fn delete_experiment(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match experiments::delete_experiment(pool, &id).await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => not_found("Experiment"),
        Err(e) => internal_error(e),
    }
}
