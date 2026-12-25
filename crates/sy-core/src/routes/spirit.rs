//! Spirit routes — config, passions, inspirations, pains (CRUD, as in the TS
//! `spirit/spirit-routes.ts`), prompt preview, stats.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde::Deserialize;

use crate::db::spirit;
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/spirit/config", get(spirit_config))
        .route(
            "/api/v1/spirit/passions",
            get(list_passions).post(create_passion),
        )
        .route(
            "/api/v1/spirit/passions/{id}",
            get(get_passion).put(update_passion).delete(delete_passion),
        )
        .route(
            "/api/v1/spirit/inspirations",
            get(list_inspirations).post(create_inspiration),
        )
        .route(
            "/api/v1/spirit/inspirations/{id}",
            get(get_inspiration)
                .put(update_inspiration)
                .delete(delete_inspiration),
        )
        .route("/api/v1/spirit/pains", get(list_pains).post(create_pain))
        .route(
            "/api/v1/spirit/pains/{id}",
            get(get_pain).put(update_pain).delete(delete_pain),
        )
        .route("/api/v1/spirit/prompt/preview", get(prompt_preview))
        .route("/api/v1/spirit/stats", get(spirit_stats))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SpiritQuery {
    personality_id: Option<String>,
}

/// GET /api/v1/spirit/config — spirit module configuration.
async fn spirit_config(State(state): State<AppState>) -> impl IntoResponse {
    let db_available = state.db().is_some();
    Json(serde_json::json!({
        "enabled": true,
        "dbConnected": db_available,
        "defaultPersonalityId": serde_json::Value::Null,
        "moodDecayRate": 0.05,
        "promptInjection": true,
    }))
    .into_response()
}

async fn list_passions(
    State(state): State<AppState>,
    Query(q): Query<SpiritQuery>,
) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    match spirit::list_passions(pool, q.personality_id.as_deref()).await {
        Ok(rows) => Json(serde_json::json!({"passions": rows})).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": e.to_string()})),
        )
            .into_response(),
    }
}

async fn list_inspirations(
    State(state): State<AppState>,
    Query(q): Query<SpiritQuery>,
) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    match spirit::list_inspirations(pool, q.personality_id.as_deref()).await {
        Ok(rows) => Json(serde_json::json!({"inspirations": rows})).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": e.to_string()})),
        )
            .into_response(),
    }
}

async fn list_pains(
    State(state): State<AppState>,
    Query(q): Query<SpiritQuery>,
) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    match spirit::list_pains(pool, q.personality_id.as_deref()).await {
        Ok(rows) => Json(serde_json::json!({"pains": rows})).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": e.to_string()})),
        )
            .into_response(),
    }
}

async fn get_passion(State(state): State<AppState>, Path(id): Path<String>) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    match spirit::get_passion(pool, &id).await {
        Ok(Some(row)) => Json(serde_json::to_value(row).unwrap()).into_response(),
        Ok(None) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({"error": "Passion not found"})),
        )
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": e.to_string()})),
        )
            .into_response(),
    }
}

async fn get_inspiration(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    match spirit::get_inspiration(pool, &id).await {
        Ok(Some(row)) => Json(serde_json::to_value(row).unwrap()).into_response(),
        Ok(None) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({"error": "Inspiration not found"})),
        )
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": e.to_string()})),
        )
            .into_response(),
    }
}

async fn get_pain(State(state): State<AppState>, Path(id): Path<String>) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    match spirit::get_pain(pool, &id).await {
        Ok(Some(row)) => Json(serde_json::to_value(row).unwrap()).into_response(),
        Ok(None) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({"error": "Pain not found"})),
        )
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": e.to_string()})),
        )
            .into_response(),
    }
}

fn error(status: StatusCode, message: impl Into<String>) -> Response {
    (status, Json(serde_json::json!({ "error": message.into() }))).into_response()
}

fn no_database() -> Response {
    error(StatusCode::SERVICE_UNAVAILABLE, "Database not available")
}

fn internal(e: sqlx::Error) -> Response {
    tracing::error!(error = %e, "spirit query failed");
    error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
}

/// The answer to a create: `201 { <kind>: row }`, or 400 when the list is full.
fn created<T: serde::Serialize>(kind: &str, result: Result<Option<T>, sqlx::Error>) -> Response {
    match result {
        Ok(Some(row)) => {
            (StatusCode::CREATED, Json(serde_json::json!({ kind: row }))).into_response()
        }
        Ok(None) => error(
            StatusCode::BAD_REQUEST,
            format!("Maximum {kind} limit reached ({})", spirit::MAX_ENTRIES),
        ),
        Err(e) => internal(e),
    }
}

/// The answer to an update: `{ <kind>: row }`, or 404.
fn updated<T: serde::Serialize>(
    kind: &str,
    missing: &str,
    result: Result<Option<T>, sqlx::Error>,
) -> Response {
    match result {
        Ok(Some(row)) => Json(serde_json::json!({ kind: row })).into_response(),
        Ok(None) => error(StatusCode::NOT_FOUND, missing),
        Err(e) => internal(e),
    }
}

/// The answer to a delete: 204, or 404.
fn deleted(missing: &str, result: Result<bool, sqlx::Error>) -> Response {
    match result {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => error(StatusCode::NOT_FOUND, missing),
        Err(e) => internal(e),
    }
}

/// POST /api/v1/spirit/passions — `201 { passion }`.
async fn create_passion(
    State(state): State<AppState>,
    Json(input): Json<spirit::PassionInput>,
) -> Response {
    if let Err(message) = input.validate(true) {
        return error(StatusCode::BAD_REQUEST, message);
    }
    let Some(pool) = state.db() else {
        return no_database();
    };
    let id = uuid::Uuid::now_v7().to_string();
    created("passion", spirit::create_passion(pool, &id, &input).await)
}

/// PUT /api/v1/spirit/passions/{id} — `{ passion }`.
async fn update_passion(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(input): Json<spirit::PassionInput>,
) -> Response {
    if let Err(message) = input.validate(false) {
        return error(StatusCode::BAD_REQUEST, message);
    }
    let Some(pool) = state.db() else {
        return no_database();
    };
    updated(
        "passion",
        "Passion not found",
        spirit::update_passion(pool, &id, &input).await,
    )
}

/// DELETE /api/v1/spirit/passions/{id} — 204.
async fn delete_passion(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return no_database();
    };
    deleted("Passion not found", spirit::delete_passion(pool, &id).await)
}

/// POST /api/v1/spirit/inspirations — `201 { inspiration }`.
async fn create_inspiration(
    State(state): State<AppState>,
    Json(input): Json<spirit::InspirationInput>,
) -> Response {
    if let Err(message) = input.validate(true) {
        return error(StatusCode::BAD_REQUEST, message);
    }
    let Some(pool) = state.db() else {
        return no_database();
    };
    let id = uuid::Uuid::now_v7().to_string();
    created(
        "inspiration",
        spirit::create_inspiration(pool, &id, &input).await,
    )
}

/// PUT /api/v1/spirit/inspirations/{id} — `{ inspiration }`.
async fn update_inspiration(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(input): Json<spirit::InspirationInput>,
) -> Response {
    if let Err(message) = input.validate(false) {
        return error(StatusCode::BAD_REQUEST, message);
    }
    let Some(pool) = state.db() else {
        return no_database();
    };
    updated(
        "inspiration",
        "Inspiration not found",
        spirit::update_inspiration(pool, &id, &input).await,
    )
}

/// DELETE /api/v1/spirit/inspirations/{id} — 204.
async fn delete_inspiration(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return no_database();
    };
    deleted(
        "Inspiration not found",
        spirit::delete_inspiration(pool, &id).await,
    )
}

/// POST /api/v1/spirit/pains — `201 { pain }`.
async fn create_pain(
    State(state): State<AppState>,
    Json(input): Json<spirit::PainInput>,
) -> Response {
    if let Err(message) = input.validate(true) {
        return error(StatusCode::BAD_REQUEST, message);
    }
    let Some(pool) = state.db() else {
        return no_database();
    };
    let id = uuid::Uuid::now_v7().to_string();
    created("pain", spirit::create_pain(pool, &id, &input).await)
}

/// PUT /api/v1/spirit/pains/{id} — `{ pain }`.
async fn update_pain(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(input): Json<spirit::PainInput>,
) -> Response {
    if let Err(message) = input.validate(false) {
        return error(StatusCode::BAD_REQUEST, message);
    }
    let Some(pool) = state.db() else {
        return no_database();
    };
    updated(
        "pain",
        "Pain not found",
        spirit::update_pain(pool, &id, &input).await,
    )
}

/// DELETE /api/v1/spirit/pains/{id} — 204.
async fn delete_pain(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return no_database();
    };
    deleted("Pain not found", spirit::delete_pain(pool, &id).await)
}

/// GET /api/v1/spirit/prompt/preview — preview the spirit-injected prompt.
async fn prompt_preview(State(state): State<AppState>) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    let passions = spirit::list_passions(pool, None).await.unwrap_or_default();
    let inspirations = spirit::list_inspirations(pool, None)
        .await
        .unwrap_or_default();
    let pains = spirit::list_pains(pool, None).await.unwrap_or_default();
    Json(serde_json::json!({
        "passions": passions.len(),
        "inspirations": inspirations.len(),
        "pains": pains.len(),
        "preview": "Spirit prompt injection preview — aggregated from active passions, inspirations, and pains",
    }))
    .into_response()
}

/// GET /api/v1/spirit/stats — spirit module statistics.
async fn spirit_stats(State(state): State<AppState>) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    let passions = spirit::list_passions(pool, None).await.unwrap_or_default();
    let inspirations = spirit::list_inspirations(pool, None)
        .await
        .unwrap_or_default();
    let pains = spirit::list_pains(pool, None).await.unwrap_or_default();
    Json(serde_json::json!({
        "totalPassions": passions.len(),
        "totalInspirations": inspirations.len(),
        "totalPains": pains.len(),
        "activePassions": passions.iter().filter(|p| p.is_active).count(),
        "activeInspirations": inspirations.iter().filter(|i| i.is_active).count(),
        "activePains": pains.iter().filter(|p| p.is_active).count(),
    }))
    .into_response()
}
