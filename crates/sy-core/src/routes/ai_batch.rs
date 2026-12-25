//! AI batch inference and cache routes (TS `batch-inference-routes`), and
//! inline completion. This server neither runs batches nor caches replies.
//!
//! GET    /api/v1/ai/batch           — list batch jobs
//! POST   /api/v1/ai/batch           — 501
//! GET    /api/v1/ai/batch/{id}      — get a batch job
//! DELETE /api/v1/ai/batch/{id}      — cancel a batch job
//! GET    /api/v1/ai/cache/stats     — cache statistics
//! POST   /api/v1/ai/cache/clear     — 501
//! POST   /api/v1/ai/warmup          — 501
//! POST   /api/v1/ai/inline-complete — inline text completion

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use uuid::Uuid;

use crate::db::batch;
use crate::routes::respond::{db_unavailable, error, internal_error, not_implemented};
use crate::state::AppState;
use crate::types::config::env_value;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/ai/batch",
            get(list_batch_jobs).post(no_batch_runner),
        )
        .route(
            "/api/v1/ai/batch/{id}",
            get(get_batch_job).delete(cancel_batch_job),
        )
        .route("/api/v1/ai/cache/stats", get(cache_stats))
        .route("/api/v1/ai/cache/clear", post(no_cache))
        .route("/api/v1/ai/warmup", post(no_cache))
        .route("/api/v1/ai/inline-complete", post(inline_complete))
}

// ── Batch Inference ─────────────────────────────────────────────────────

async fn no_batch_runner() -> Response {
    not_implemented("This server has no batch runner: a submitted batch would never be processed")
}

/// GET /api/v1/ai/batch — a bare array, newest first.
async fn list_batch_jobs(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match batch::list_jobs(pool).await {
        Ok(jobs) => Json(jobs).into_response(),
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/ai/batch/{id}
async fn get_batch_job(State(state): State<AppState>, Path(id): Path<Uuid>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match batch::get_job(pool, id).await {
        Ok(Some(job)) => Json(job).into_response(),
        Ok(None) => error(StatusCode::NOT_FOUND, "Batch job not found"),
        Err(e) => internal_error(e),
    }
}

/// DELETE /api/v1/ai/batch/{id} — cancels it; the record stays.
async fn cancel_batch_job(State(state): State<AppState>, Path(id): Path<Uuid>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match batch::cancel_job(pool, id).await {
        Ok(true) => Json(serde_json::json!({ "ok": true })).into_response(),
        Ok(false) => error(
            StatusCode::NOT_FOUND,
            "Batch job not found or already completed",
        ),
        Err(e) => internal_error(e),
    }
}

// ── AI Cache ────────────────────────────────────────────────────────────

/// GET /api/v1/ai/cache/stats — `null` for a cache that does not exist, as
/// the TS gateway answered; this server has neither.
async fn cache_stats() -> Response {
    Json(serde_json::json!({ "lru": null, "semantic": null })).into_response()
}

async fn no_cache() -> Response {
    not_implemented(
        "This server does not cache model replies, so there is nothing to clear or warm",
    )
}

// ── Inline Completion ───────────────────────────────────────────────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InlineCompleteRequest {
    prefix: String,
    suffix: Option<String>,
    language: Option<String>,
    model: Option<String>,
    #[serde(default = "default_max_tokens")]
    max_tokens: u32,
}

fn default_max_tokens() -> u32 {
    128
}

/// POST /api/v1/ai/inline-complete — inline / fill-in-the-middle text completion.
async fn inline_complete(
    State(_state): State<AppState>,
    Json(body): Json<InlineCompleteRequest>,
) -> impl IntoResponse {
    if body.prefix.trim().is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({"error": "prefix is required"})),
        )
            .into_response();
    }

    let base_url = env_value("HOOSH_URL").unwrap_or_else(|| "http://127.0.0.1:8088".to_string());
    let url = format!("{base_url}/v1/completions");
    let model = body.model.as_deref().unwrap_or("default");

    let mut req_body = serde_json::json!({
        "model": model,
        "prompt": body.prefix,
        "max_tokens": body.max_tokens,
        "stream": false,
    });
    if let Some(suffix) = &body.suffix {
        req_body["suffix"] = serde_json::Value::String(suffix.clone());
    }

    let client = crate::net::client();
    match client.post(&url).json(&req_body).send().await {
        Ok(r) if r.status().is_success() => {
            let oai: serde_json::Value = match r.json().await {
                Ok(v) => v,
                Err(e) => {
                    return (
                        StatusCode::BAD_GATEWAY,
                        Json(
                            serde_json::json!({"error": format!("Failed to parse response: {e}")}),
                        ),
                    )
                        .into_response();
                }
            };
            let completion = oai
                .get("choices")
                .and_then(|c| c.get(0))
                .and_then(|c| c.get("text"))
                .and_then(|t| t.as_str())
                .unwrap_or("");
            let response_model = oai.get("model").and_then(|m| m.as_str()).unwrap_or(model);
            Json(serde_json::json!({
                "completion": completion,
                "model": response_model,
                "language": body.language,
            }))
            .into_response()
        }
        Ok(r) => {
            let status = r.status().as_u16();
            let err = r.text().await.unwrap_or_default();
            (
                StatusCode::BAD_GATEWAY,
                Json(serde_json::json!({"error": format!("LLM error ({status}): {err}")})),
            )
                .into_response()
        }
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({"error": format!("Failed to connect to LLM: {e}")})),
        )
            .into_response(),
    }
}
