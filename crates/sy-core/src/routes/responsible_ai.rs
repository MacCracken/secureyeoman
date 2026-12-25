//! Responsible AI routes (TS `responsible-ai-routes`): model cards. The
//! analyses need data that evaluations here do not carry, and answer 501.

use axum::extract::{Path, Query, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{DateTime, SecondsFormat};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::db::responsible_ai::{self, ModelCardRow, NewModelCard};
use crate::routes::respond::{db_unavailable, error, internal_error, not_implemented};
use crate::state::AppState;

const BASE: &str = "/api/v1/responsible-ai";

pub fn router() -> Router<AppState> {
    let mut router = Router::new()
        .route(
            "/api/v1/responsible-ai/model-cards",
            get(list_model_cards).post(create_model_card),
        )
        .route(
            "/api/v1/responsible-ai/model-cards/{id}",
            get(get_model_card),
        )
        .route(
            "/api/v1/responsible-ai/model-cards/{id}/markdown",
            get(get_model_card_markdown),
        )
        .route(
            "/api/v1/responsible-ai/model-cards/by-personality/{personalityId}",
            get(get_model_card_by_personality),
        )
        .route(
            "/api/v1/responsible-ai/provenance/redact/{userId}",
            post(no_provenance),
        );
    for analysis in ["cohort-analysis", "fairness", "shap"] {
        router = router
            .route(
                &format!("{BASE}/{analysis}"),
                get(no_analysis).post(no_analysis),
            )
            .route(&format!("{BASE}/{analysis}/{{id}}"), get(no_analysis));
    }
    for query in ["", "/summary/{datasetId}", "/user/{userId}"] {
        router = router.route(&format!("{BASE}/provenance{query}"), get(no_provenance));
    }
    router
}

async fn no_analysis() -> Response {
    not_implemented(
        "This server does not compute cohort, fairness or SHAP analyses: it has no model judge, \
         and evaluation samples do not record the attributes to compare",
    )
}

/// Not an empty list, and not `{ redacted: 0 }`: either would read as "your
/// data was never used".
async fn no_provenance() -> Response {
    not_implemented(
        "This server does not record which conversations went into a training dataset, so it can \
         neither look up nor redact them",
    )
}

// ── Model cards ─────────────────────────────────────────────────────────

const CARD_MISSING: &str = "Model card not found";
const RISK_CLASSES: [&str; 4] = ["minimal", "limited", "high", "unacceptable"];
const DEFAULT_INTENDED_USE: &str = "General-purpose conversational AI assistant.";
const DEFAULT_LIMITATIONS: &str = "Model may generate inaccurate or biased outputs. \
     Not suitable for high-stakes decisions without human oversight.";

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct ModelCardBody {
    personality_id: String,
    model_name: String,
    version: Option<String>,
    intended_use: Option<String>,
    limitations: Option<String>,
    ethical_considerations: Option<String>,
    risk_classification: Option<String>,
}

fn given(text: &Option<String>) -> Option<&str> {
    text.as_deref().filter(|t| !t.trim().is_empty())
}

fn found<T: Serialize>(row: Result<Option<T>, sqlx::Error>, missing: &str) -> Response {
    match row {
        Ok(Some(row)) => Json(row).into_response(),
        Ok(None) => error(StatusCode::NOT_FOUND, missing),
        Err(e) => internal_error(e),
    }
}

async fn create_model_card(
    State(state): State<AppState>,
    Json(body): Json<ModelCardBody>,
) -> Response {
    if body.personality_id.trim().is_empty() || body.model_name.trim().is_empty() {
        return error(
            StatusCode::BAD_REQUEST,
            "personalityId and modelName are required",
        );
    }
    let risk_classification = given(&body.risk_classification);
    if risk_classification.is_some_and(|class| !RISK_CLASSES.contains(&class)) {
        return error(
            StatusCode::BAD_REQUEST,
            "riskClassification must be minimal, limited, high or unacceptable",
        );
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let card = NewModelCard {
        personality_id: &body.personality_id,
        model_name: &body.model_name,
        version: given(&body.version),
        intended_use: given(&body.intended_use).unwrap_or(DEFAULT_INTENDED_USE),
        limitations: given(&body.limitations).unwrap_or(DEFAULT_LIMITATIONS),
        ethical_considerations: given(&body.ethical_considerations),
        risk_classification,
    };
    let id = Uuid::now_v7().to_string();
    match responsible_ai::create_model_card(pool, &id, &card).await {
        Ok(card) => (StatusCode::CREATED, Json(card)).into_response(),
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CardQuery {
    personality_id: Option<String>,
    limit: Option<i64>,
}

/// GET /api/v1/responsible-ai/model-cards — `{ items }`, latest first.
async fn list_model_cards(State(state): State<AppState>, Query(q): Query<CardQuery>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let limit = q.limit.filter(|l| *l >= 1).unwrap_or(50).min(200);
    match responsible_ai::list_model_cards(pool, q.personality_id.as_deref(), limit).await {
        Ok(items) => Json(serde_json::json!({ "items": items })).into_response(),
        Err(e) => internal_error(e),
    }
}

async fn get_model_card(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    found(
        responsible_ai::get_model_card(pool, &id).await,
        CARD_MISSING,
    )
}

/// GET /api/v1/responsible-ai/model-cards/by-personality/{personalityId} —
/// its latest card.
async fn get_model_card_by_personality(
    State(state): State<AppState>,
    Path(personality_id): Path<String>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let latest = responsible_ai::list_model_cards(pool, Some(&personality_id), 1).await;
    found(
        latest.map(|cards| cards.into_iter().next()),
        "No model card found for personality",
    )
}

/// The card in the Hugging Face model card format.
fn markdown(card: &ModelCardRow) -> String {
    let mut text = format!("# Model Card: {}\n\n", card.model_name);
    if let Some(version) = &card.version {
        text.push_str(&format!("**Version**: {version}\n"));
    }
    text.push_str(&format!("**Personality**: {}\n", card.personality_id));
    if let Some(class) = &card.risk_classification {
        text.push_str(&format!("**EU AI Act Risk Classification**: {class}\n"));
    }
    for (title, body) in [
        ("Intended Use", Some(&card.intended_use)),
        ("Limitations", Some(&card.limitations)),
        (
            "Ethical Considerations",
            card.ethical_considerations.as_ref(),
        ),
    ] {
        if let Some(body) = body {
            text.push_str(&format!("\n## {title}\n\n{body}\n"));
        }
    }
    let created = DateTime::from_timestamp_millis(card.created_at)
        .unwrap_or_default()
        .to_rfc3339_opts(SecondsFormat::Millis, true);
    text.push_str(&format!("\n---\n*Generated at {created}*\n"));
    text
}

async fn get_model_card_markdown(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match responsible_ai::get_model_card(pool, &id).await {
        Ok(Some(card)) => (
            [(header::CONTENT_TYPE, "text/markdown; charset=utf-8")],
            markdown(&card),
        )
            .into_response(),
        Ok(None) => error(StatusCode::NOT_FOUND, CARD_MISSING),
        Err(e) => internal_error(e),
    }
}
