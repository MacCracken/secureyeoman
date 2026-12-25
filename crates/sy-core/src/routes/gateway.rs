//! Gateway routes — system info, version, ecosystem services.

use axum::extract::State;
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;

use super::chat::chat_personality;
use crate::llm::call::Caller;
use crate::llm::{self, LlmError};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/gateway", get(overview))
        .route("/api/v1/gateway", post(gateway_proxy))
        .route("/api/v1/gateway/info", get(info))
        .route("/api/v1/gateway/version", get(version))
    // NOTE: /api/v1/ecosystem/services lives in ecosystem.rs
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GatewayProxyRequest {
    messages: Vec<serde_json::Value>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    personality_id: Option<String>,
}

/// POST /api/v1/gateway — pass messages on to the model chat would use, or to
/// the one named, and return the provider's own answer. Not streamed.
async fn gateway_proxy(
    State(state): State<AppState>,
    Json(body): Json<GatewayProxyRequest>,
) -> impl IntoResponse {
    match proxy(&state, body).await {
        Ok(answer) => Json(answer).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn proxy(state: &AppState, body: GatewayProxyRequest) -> Result<serde_json::Value, LlmError> {
    let personality = match state.db() {
        Some(pool) => chat_personality(pool, body.personality_id.as_deref()).await?,
        None => None,
    };
    let pinned = personality.as_ref().and_then(|p| p.default_model.as_ref());
    let target = llm::resolve(state.db(), body.model.as_deref(), pinned).await?;
    let caller = Caller::new(state, "gateway", personality.as_ref());
    llm::ask(caller, &target, body.messages).await
}

/// Gateway overview — combined info, version, and services in one response.
async fn overview(State(state): State<AppState>) -> impl IntoResponse {
    Json(serde_json::json!({
        "version": state.version(),
        "uptimeSeconds": state.uptime_seconds(),
        "environment": state.config().environment,
        "engine": "sy-core (axum)",
        "services": [
            {"id": "agnostic", "displayName": "Agnostic Agentic System", "defaultUrl": "http://127.0.0.1:8000"},
            {"id": "agnos", "displayName": "AGNOS Runtime", "defaultUrl": "http://127.0.0.1:8090"},
            {"id": "daimon", "displayName": "Daimon Agent Orchestrator", "defaultUrl": "http://127.0.0.1:8090"},
            {"id": "ifran", "displayName": "Ifran LLM Controller", "defaultUrl": "http://127.0.0.1:8420"},
            {"id": "delta", "displayName": "Delta Code Forge", "defaultUrl": "http://127.0.0.1:8070"},
            {"id": "bullshift", "displayName": "BullShift Trading", "defaultUrl": "http://127.0.0.1:8787"},
            {"id": "shruti", "displayName": "Shruti DAW", "defaultUrl": "http://127.0.0.1:8050"},
            {"id": "rasa", "displayName": "Rasa Image Editor", "defaultUrl": "stdio://rasa-mcp"},
            {"id": "mneme", "displayName": "Mneme Knowledge Base", "defaultUrl": "http://127.0.0.1:3838"},
        ]
    }))
}

async fn info(State(state): State<AppState>) -> impl IntoResponse {
    Json(serde_json::json!({
        "version": state.version(),
        "uptimeSeconds": state.uptime_seconds(),
        "environment": state.config().environment,
        "engine": "sy-core (axum)",
    }))
}

async fn version(State(state): State<AppState>) -> impl IntoResponse {
    Json(serde_json::json!({
        "version": state.version(),
        "engine": "sy-core",
    }))
}
