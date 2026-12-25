//! Model management routes — model info, defaults, routing, Ollama management.

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::routing::{delete, get, patch, post};
use axum::{Json, Router};
use serde::Deserialize;
use std::convert::Infallible;
use std::sync::LazyLock;
use std::time::Duration;
use tokio::sync::Mutex;

use crate::db::models as model_db;
use crate::llm::{self, LlmError, Provider, Target, pricing};
use crate::state::AppState;

/// In-memory cache for model info (provider model lists are slow to query).
struct ModelInfoCache {
    data: Option<serde_json::Value>,
    fetched_at: std::time::Instant,
}

static MODEL_INFO_CACHE: LazyLock<Mutex<ModelInfoCache>> = LazyLock::new(|| {
    Mutex::new(ModelInfoCache {
        data: None,
        fetched_at: std::time::Instant::now(),
    })
});

const MODEL_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(10);

/// Drop the cached /model/info response so the next request re-probes providers.
/// Call this whenever a provider credential or the chosen model changes.
pub async fn invalidate_model_info_cache() {
    let mut cache = MODEL_INFO_CACHE.lock().await;
    cache.data = None;
}

pub fn router() -> Router<AppState> {
    Router::new()
        // Model info & config
        .route("/api/v1/model/info", get(get_model_info))
        .route("/api/v1/model/switch", post(switch_model))
        // Default model
        .route("/api/v1/model/default", get(get_default_model))
        .route("/api/v1/model/default", post(set_default_model))
        .route("/api/v1/model/default", delete(clear_default_model))
        // Cost & routing
        .route(
            "/api/v1/model/cost-recommendations",
            get(cost_recommendations),
        )
        .route("/api/v1/model/routing-stats", get(routing_stats))
        .route(
            "/api/v1/model/routing-suggestions",
            get(routing_suggestions),
        )
        .route("/api/v1/model/providers", get(list_providers))
        // Ollama management
        .route("/api/v1/model/ollama/pull", post(ollama_pull))
        .route("/api/v1/model/ollama/list", post(ollama_list))
        .route("/api/v1/model/ollama/{name}", delete(ollama_delete))
        // Health
        .route("/api/v1/model/health", get(model_health))
        .route("/api/v1/ai/health", get(ai_health))
        // Model configuration (dashboard settings page)
        .route("/api/v1/model/config", get(get_model_config))
        .route("/api/v1/model/config", patch(update_model_config))
}

#[derive(Deserialize)]
struct OllamaPullRequest {
    model: String,
}

fn ollama_base_url() -> String {
    llm::provider("ollama").map_or_else(String::new, Provider::base_url)
}

/// POST /api/v1/model/ollama/pull — download a model, with Ollama's progress as
/// server-sent events: `{ status, digest?, total?, completed? }`, at the end
/// `{ status: "done" }` or `{ error }`.
async fn ollama_pull(Json(body): Json<OllamaPullRequest>) -> impl IntoResponse {
    if body.model.trim().is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "model is required" })),
        )
            .into_response();
    }
    let response = match crate::net::client()
        .post(format!("{}/api/pull", ollama_base_url()))
        .json(&serde_json::json!({ "model": body.model, "stream": true }))
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => r,
        Ok(r) => {
            let status = r.status().as_u16();
            let err = r.text().await.unwrap_or_default();
            return (
                StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY),
                Json(serde_json::json!({"error": format!("Ollama error: {err}")})),
            )
                .into_response();
        }
        Err(e) => {
            return (
                StatusCode::BAD_GATEWAY,
                Json(serde_json::json!({"error": format!("Failed to connect to Ollama: {e}")})),
            )
                .into_response();
        }
    };

    let (tx, rx) = tokio::sync::mpsc::channel(64);
    // In a task of its own: Ollama stops a download whose client leaves, and
    // the browser may.
    tokio::spawn(async move {
        let last = match relay_pull(response, &tx).await {
            Ok(()) => serde_json::json!({ "status": "done" }),
            Err(e) => {
                tracing::warn!(model = body.model, error = %e, "model download failed");
                serde_json::json!({ "error": e })
            }
        };
        let _ = tx.send(progress_event(&last)).await;
    });
    Sse::new(tokio_stream::wrappers::ReceiverStream::new(rx))
        .keep_alive(KeepAlive::new().interval(std::time::Duration::from_secs(10)))
        .into_response()
}

fn progress_event(progress: &serde_json::Value) -> Result<Event, Infallible> {
    Ok(Event::default().data(progress.to_string()))
}

/// Longest line of Ollama's progress; they have a few hundred bytes.
const MAX_PROGRESS_BYTES: usize = 64 * 1024;

/// Pass on the progress, a JSON object a line, until the download is complete.
async fn relay_pull(
    mut response: reqwest::Response,
    tx: &tokio::sync::mpsc::Sender<Result<Event, Infallible>>,
) -> Result<(), String> {
    let mut pending = Vec::new();
    let mut complete = false;
    while let Some(chunk) = response.chunk().await.map_err(llm::reason)? {
        pending.extend_from_slice(&chunk);
        while let Some(end) = pending.iter().position(|&b| b == b'\n') {
            let line: Vec<u8> = pending.drain(..=end).collect();
            if line.trim_ascii().is_empty() {
                continue;
            }
            let progress: serde_json::Value =
                serde_json::from_slice(&line).map_err(|_| "unreadable answer from Ollama")?;
            if let Some(error) = progress["error"].as_str() {
                return Err(error.to_string());
            }
            complete = progress["status"] == "success";
            // Nobody may be listening any more.
            let _ = tx.send(progress_event(&progress)).await;
        }
        if pending.len() > MAX_PROGRESS_BYTES {
            return Err("unreadable answer from Ollama".into());
        }
    }
    if complete {
        Ok(())
    } else {
        Err("Ollama ended the download before it was complete".into())
    }
}

// ── Model Info ──────────────────────────────────────────────────────────

fn database_unavailable() -> axum::response::Response {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        Json(serde_json::json!({"error": "Database not available"})),
    )
        .into_response()
}

/// How long a provider may take to list its models.
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);

/// The models a provider offers now, as the dashboard reads them; empty when
/// it is not set up or does not answer.
async fn offered_models(provider: &'static Provider) -> Vec<serde_json::Value> {
    // Ollama is looked for at its default address too; its own list has the
    // sizes the OpenAI-compatible one lacks.
    let is_ollama = provider.id == "ollama";
    if !is_ollama && !provider.is_configured() {
        return Vec::new();
    }
    let (request, list, id) = if is_ollama {
        let url = format!("{}/api/tags", provider.base_url());
        (crate::net::client().get(url), "models", "name")
    } else {
        (provider.models_request(), "data", "id")
    };
    let answer = match request.timeout(PROBE_TIMEOUT).send().await {
        Ok(r) if r.status().is_success() => r.json::<serde_json::Value>().await.ok(),
        Ok(r) => {
            tracing::warn!(provider = provider.id, status = %r.status(), "model list refused");
            None
        }
        Err(e) => {
            // No Ollama at its default address is the normal case.
            tracing::debug!(provider = provider.id, error = %e.without_url(), "model list failed");
            None
        }
    };
    let models = answer.as_ref().and_then(|a| a[list].as_array());
    models
        .into_iter()
        .flatten()
        .filter_map(|m| Some((m, m[id].as_str()?)))
        // OpenAI lists its audio, image and embedding models as well.
        .filter(|(_, id)| {
            provider.id != "openai" || ["gpt-", "o1", "o3", "o4"].iter().any(|p| id.starts_with(p))
        })
        .map(|(m, id)| {
            let price = if provider.local {
                Some((0.0, 0.0, None))
            } else {
                pricing::price(provider.id, id, 0).map(|p| (p.input, p.output, p.cached_input))
            };
            let mut entry = serde_json::json!({
                "provider": provider.id,
                "model": id,
                "name": m["display_name"].as_str().unwrap_or(id),
                "inputPer1M": price.map(|p| p.0),
                "outputPer1M": price.map(|p| p.1),
            });
            if let Some((_, _, Some(cached))) = price {
                entry["cachedInputPer1M"] = cached.into();
            }
            if let Some(size) = m["size"].as_u64() {
                entry["size"] = size.into();
            }
            entry
        })
        .collect()
}

/// GET /api/v1/model/info — the model chat uses when a personality does not
/// name its own, and the ones on offer:
/// `{ current: { provider, model, maxTokens, temperature, localFirst },
///    available: { [provider]: [{ provider, model, name, inputPer1M,
///    outputPer1M, cachedInputPer1M?, size? }] } }`.
/// A price that is not known is null, and so is `temperature`: sy-core leaves
/// it to the provider.
async fn get_model_info(State(state): State<AppState>) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return database_unavailable();
    };

    // Held while probing, so that a burst of requests probes once.
    let mut cache = MODEL_INFO_CACHE.lock().await;
    if let Some(ref data) = cache.data
        && cache.fetched_at.elapsed() < MODEL_CACHE_TTL
    {
        return Json(data.clone()).into_response();
    }

    let (provider, model) = match llm::default_choice(Some(pool)).await {
        Ok(choice) => choice,
        Err(e) => return LlmError::from(e).into_response(),
    };
    let local_first = match model_db::get_local_first(pool).await {
        Ok(on) => on,
        Err(e) => return LlmError::from(e).into_response(),
    };
    let offers = futures::future::join_all(llm::PROVIDERS.iter().map(offered_models)).await;
    let available: serde_json::Map<String, serde_json::Value> = llm::PROVIDERS
        .iter()
        .zip(offers)
        .filter(|(_, models)| !models.is_empty())
        .map(|(provider, models)| (provider.id.to_string(), models.into()))
        .collect();

    let result = serde_json::json!({
        "current": {
            "provider": provider,
            "model": model,
            "maxTokens": llm::MAX_OUTPUT_TOKENS,
            "temperature": null,
            "localFirst": local_first,
        },
        "available": available,
    });
    cache.data = Some(result.clone());
    cache.fetched_at = std::time::Instant::now();
    Json(result).into_response()
}

/// A model picked on the dashboard.
#[derive(Deserialize)]
struct ModelChoiceRequest {
    #[serde(default)]
    provider: String,
    #[serde(default)]
    model: String,
}

/// Make a model the one chat uses when a personality does not name its own.
async fn store_choice(
    state: &AppState,
    choice: &ModelChoiceRequest,
) -> Result<Target, axum::response::Response> {
    let pool = state.db().ok_or_else(database_unavailable)?;
    let (provider, model) = (choice.provider.trim(), choice.model.trim());
    if provider.is_empty() || model.is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({"error": "provider and model are required"})),
        )
            .into_response());
    }
    let target = Target::new(provider, model).map_err(|_| {
        let ids: Vec<&str> = llm::PROVIDERS.iter().map(|p| p.id).collect();
        let error = format!("Invalid provider. Must be one of: {}", ids.join(", "));
        (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": error })),
        )
            .into_response()
    })?;
    // One that cannot answer is refused now rather than at the next message.
    target
        .provider
        .check()
        .map_err(IntoResponse::into_response)?;
    model_db::set_default_model(pool, target.provider.id, model)
        .await
        .map_err(|e| LlmError::from(e).into_response())?;
    invalidate_model_info_cache().await;
    Ok(target)
}

/// POST /api/v1/model/switch — `{ success, model: "provider/model" }`. The
/// choice outlives a restart, as it did in the TS gateway.
async fn switch_model(
    State(state): State<AppState>,
    Json(body): Json<ModelChoiceRequest>,
) -> impl IntoResponse {
    match store_choice(&state, &body).await {
        Ok(target) => Json(serde_json::json!({
            "success": true,
            "model": format!("{}/{}", target.provider.id, target.model),
        }))
        .into_response(),
        Err(response) => response,
    }
}

// ── Default Model ───────────────────────────────────────────────────────

/// GET /api/v1/model/default — `{ provider, model }`, both null when none is
/// set.
async fn get_default_model(State(state): State<AppState>) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return database_unavailable();
    };
    match model_db::get_default_model(pool).await {
        Ok(stored) => {
            let (provider, model) = stored.unzip();
            Json(serde_json::json!({ "provider": provider, "model": model })).into_response()
        }
        Err(e) => LlmError::from(e).into_response(),
    }
}

/// POST /api/v1/model/default — `{ success, provider, model }`.
async fn set_default_model(
    State(state): State<AppState>,
    Json(body): Json<ModelChoiceRequest>,
) -> impl IntoResponse {
    match store_choice(&state, &body).await {
        Ok(target) => Json(serde_json::json!({
            "success": true,
            "provider": target.provider.id,
            "model": target.model,
        }))
        .into_response(),
        Err(response) => response,
    }
}

/// DELETE /api/v1/model/default — go back to what the environment offers.
async fn clear_default_model(State(state): State<AppState>) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return database_unavailable();
    };
    match model_db::clear_default_model(pool).await {
        Ok(()) => {
            invalidate_model_info_cache().await;
            StatusCode::NO_CONTENT.into_response()
        }
        Err(e) => LlmError::from(e).into_response(),
    }
}

// ── Cost & Routing (placeholder responses — real logic in TS AI client layer) ──

/// GET /api/v1/model/cost-recommendations — cost optimization suggestions.
async fn cost_recommendations(State(_state): State<AppState>) -> impl IntoResponse {
    Json(serde_json::json!({
        "recommendations": [],
        "estimatedMonthlySavings": 0.0,
        "currency": "USD",
    }))
}

/// GET /api/v1/model/routing-stats — model routing statistics.
async fn routing_stats(State(_state): State<AppState>) -> impl IntoResponse {
    Json(serde_json::json!({
        "totalRequests": 0,
        "byProvider": {},
        "byModel": {},
        "averageLatencyMs": 0,
    }))
}

/// GET /api/v1/model/routing-suggestions — routing optimization suggestions.
async fn routing_suggestions(State(_state): State<AppState>) -> impl IntoResponse {
    Json(serde_json::json!({
        "suggestions": [],
    }))
}

/// GET /api/v1/model/providers — list available AI providers.
async fn list_providers(State(_state): State<AppState>) -> impl IntoResponse {
    Json(serde_json::json!({
        "providers": [
            {"id": "ollama", "name": "Ollama", "status": "available"},
            {"id": "openai", "name": "OpenAI", "status": "available"},
            {"id": "anthropic", "name": "Anthropic", "status": "available"},
        ],
    }))
}

// ── Ollama — List & Delete ──────────────────────────────────────────────

/// POST /api/v1/model/ollama/list — list locally available Ollama models.
async fn ollama_list(State(_state): State<AppState>) -> impl IntoResponse {
    let base_url = ollama_base_url();
    let url = format!("{base_url}/api/tags");
    let client = crate::net::client();
    match client.get(&url).send().await {
        Ok(r) if r.status().is_success() => {
            let body: serde_json::Value = match r.json().await {
                Ok(v) => v,
                Err(e) => {
                    return (
                        StatusCode::BAD_GATEWAY,
                        Json(serde_json::json!({"error": format!("Failed to parse Ollama response: {e}")})),
                    )
                        .into_response();
                }
            };
            Json(body).into_response()
        }
        Ok(r) => {
            let status = r.status().as_u16();
            let err = r.text().await.unwrap_or_default();
            (
                StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY),
                Json(serde_json::json!({"error": format!("Ollama error: {err}")})),
            )
                .into_response()
        }
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({"error": format!("Failed to connect to Ollama: {e}")})),
        )
            .into_response(),
    }
}

/// DELETE /api/v1/model/ollama/{name} — delete an Ollama model by name.
async fn ollama_delete(
    State(_state): State<AppState>,
    Path(name): Path<String>,
) -> impl IntoResponse {
    let base_url = ollama_base_url();
    let url = format!("{base_url}/api/delete");
    let client = crate::net::client();
    match client
        .delete(&url)
        .json(&serde_json::json!({ "model": name }))
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => StatusCode::NO_CONTENT.into_response(),
        Ok(r) => {
            let status = r.status().as_u16();
            let err = r.text().await.unwrap_or_default();
            (
                StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY),
                Json(serde_json::json!({"error": format!("Ollama error: {err}")})),
            )
                .into_response()
        }
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({"error": format!("Failed to connect to Ollama: {e}")})),
        )
            .into_response(),
    }
}

// ── Health ──────────────────────────────────────────────────────────────

/// GET /api/v1/model/health — model service health check.
async fn model_health(State(_state): State<AppState>) -> impl IntoResponse {
    let base_url = ollama_base_url();
    let url = format!("{base_url}/api/tags");
    let client = crate::net::client();
    let ollama_ok = client
        .get(&url)
        .send()
        .await
        .is_ok_and(|r| r.status().is_success());
    Json(serde_json::json!({
        "status": if ollama_ok { "ok" } else { "degraded" },
        "ollama": if ollama_ok { "ok" } else { "unavailable" },
    }))
}

/// GET /api/v1/ai/health — whether the default model can be used:
/// `{ status, provider, model, local, baseUrl?, latencyMs? }`. A provider that
/// needs no key is asked (`reachable`, `unreachable`); of the others only the
/// key is looked at (`configured`, `missing_key`), because asking costs money.
async fn ai_health(State(state): State<AppState>) -> impl IntoResponse {
    let target = match llm::default_choice(state.db()).await {
        Ok((provider, model)) => Target::new(&provider, &model),
        Err(e) => Err(e.into()),
    };
    let Target { provider, model } = match target {
        Ok(target) => target,
        Err(e) => return e.into_response(),
    };
    let mut answer = serde_json::json!({
        "provider": provider.id,
        "model": model,
        "local": !provider.key_required(),
    });
    if provider.key_required() {
        answer["status"] = match provider.check() {
            Ok(()) => "configured".into(),
            Err(LlmError::NotConfigured { .. }) => "missing_key".into(),
            Err(e) => return e.into_response(),
        };
        return Json(answer).into_response();
    }
    let started = std::time::Instant::now();
    let asked = provider.models_request().timeout(PROBE_TIMEOUT).send();
    answer["baseUrl"] = provider.base_url().into();
    if asked.await.is_ok_and(|r| r.status().is_success()) {
        answer["status"] = "reachable".into();
        answer["latencyMs"] = u64::try_from(started.elapsed().as_millis())
            .unwrap_or(u64::MAX)
            .into();
    } else {
        answer["status"] = "unreachable".into();
    }
    Json(answer).into_response()
}

/// GET /api/v1/model/config — model configuration for the settings page.
async fn get_model_config(State(state): State<AppState>) -> impl IntoResponse {
    let (_, model) = match llm::default_choice(state.db()).await {
        Ok(choice) => choice,
        Err(e) => return LlmError::from(e).into_response(),
    };
    let enabled = |id| llm::provider(id).is_some_and(Provider::is_configured);
    Json(serde_json::json!({
        "providers": {
            "anthropic": {"enabled": enabled("anthropic"), "models": ["claude-sonnet-4-6", "claude-haiku-4-5"]},
            "openai": {"enabled": enabled("openai"), "models": ["gpt-4o", "gpt-4o-mini"]},
            "hoosh": {"enabled": true, "models": ["default"]},
        },
        "defaultModel": model,
        "routingStrategy": "priority",
        "maxTokens": llm::MAX_OUTPUT_TOKENS,
    }))
    .into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateModelConfigRequest {
    #[serde(default)]
    local_first: serde_json::Value,
}

/// PATCH /api/v1/model/config — store the local-first preference;
/// `{ success, localFirst }`. It is kept and shown; choosing the model does not
/// take it into account yet.
async fn update_model_config(
    State(state): State<AppState>,
    Json(body): Json<UpdateModelConfigRequest>,
) -> impl IntoResponse {
    let Some(on) = body.local_first.as_bool() else {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({"error": "localFirst (boolean) is required"})),
        )
            .into_response();
    };
    let Some(pool) = state.db() else {
        return database_unavailable();
    };
    match model_db::set_local_first(pool, on).await {
        Ok(()) => {
            invalidate_model_info_cache().await;
            Json(serde_json::json!({ "success": true, "localFirst": on })).into_response()
        }
        Err(e) => LlmError::from(e).into_response(),
    }
}
