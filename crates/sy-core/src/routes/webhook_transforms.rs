//! Webhook transform routes — rules that reshape inbound webhook payloads (TS
//! `integration-routes.ts`).

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde::Deserialize;

use crate::db::webhook_transforms::{self, TransformFields};
use crate::routes::respond::{bad_request, db_unavailable, internal_error, not_found};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/webhook-transforms",
            get(list_transforms).post(create_transform),
        )
        .route(
            "/api/v1/webhook-transforms/{id}",
            get(get_transform)
                .put(update_transform)
                .delete(delete_transform),
        )
}

const WHAT: &str = "Transform rule";

/// What is wrong with the fields that were sent, if anything.
fn invalid(rule: &TransformFields) -> Option<&'static str> {
    if rule
        .name
        .as_ref()
        .is_some_and(|name| name.trim().is_empty())
    {
        return Some("name cannot be empty");
    }
    rule.extract_rules
        .iter()
        .flatten()
        .any(|extract| extract.field.is_empty() || !extract.path.starts_with('$'))
        .then_some("Each extract rule needs a field and a path that starts with $")
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TransformQuery {
    integration_id: Option<String>,
    enabled: Option<String>,
}

/// GET /api/v1/webhook-transforms — in the order they are applied;
/// `{ rules, total }`.
async fn list_transforms(
    State(state): State<AppState>,
    Query(q): Query<TransformQuery>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let enabled = q.enabled.map(|e| e == "true");
    match webhook_transforms::list_transforms(pool, q.integration_id.as_deref(), enabled).await {
        Ok(rows) => Json(serde_json::json!({ "total": rows.len(), "rules": rows })).into_response(),
        Err(e) => internal_error(e),
    }
}

/// POST /api/v1/webhook-transforms — 201 `{ rule }`.
async fn create_transform(
    State(state): State<AppState>,
    Json(body): Json<TransformFields>,
) -> Response {
    if body.name.is_none() {
        return bad_request("name is required");
    }
    if let Some(why) = invalid(&body) {
        return bad_request(why);
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match webhook_transforms::create_transform(pool, &body).await {
        Ok(row) => (
            StatusCode::CREATED,
            Json(serde_json::json!({ "rule": row })),
        )
            .into_response(),
        Err(e) => internal_error(e),
    }
}

async fn get_transform(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match webhook_transforms::get_transform(pool, &id).await {
        Ok(Some(row)) => Json(serde_json::json!({ "rule": row })).into_response(),
        Ok(None) => not_found(WHAT),
        Err(e) => internal_error(e),
    }
}

/// PUT /api/v1/webhook-transforms/{id} — partial update; `{ rule }`.
async fn update_transform(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<TransformFields>,
) -> Response {
    if let Some(why) = invalid(&body) {
        return bad_request(why);
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match webhook_transforms::update_transform(pool, &id, &body).await {
        Ok(Some(row)) => Json(serde_json::json!({ "rule": row })).into_response(),
        Ok(None) => not_found(WHAT),
        Err(e) => internal_error(e),
    }
}

async fn delete_transform(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match webhook_transforms::delete_transform(pool, &id).await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => not_found(WHAT),
        Err(e) => internal_error(e),
    }
}
