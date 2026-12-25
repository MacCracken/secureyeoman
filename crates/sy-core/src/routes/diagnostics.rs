//! Diagnostics routes — what sub-agents report about themselves, and the
//! hardware and models this server finds.

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex, PoisonError};
use std::time::Duration;

use axum::extract::Path;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};

use crate::routes::respond::{bad_request, error, not_implemented};
use crate::state::AppState;
use crate::types::config::env_value;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/diagnostics/agent-report", post(report_agent))
        .route(
            "/api/v1/diagnostics/agent-report/{agentId}",
            get(get_report),
        )
        .route(
            "/api/v1/diagnostics/ping-integrations",
            get(ping_integrations),
        )
        // System hardware/GPU probe
        .route("/api/v1/system/gpu", get(gpu_status))
        .route("/api/v1/system/local-models", get(local_models))
}

/// What the MCP tool `diag_report_status` sends about a sub-agent.
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct AgentReport {
    agent_id: String,
    #[serde(default)]
    uptime: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    task_count: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    memory_rss_mb: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    notes: Option<String>,
    #[serde(skip_deserializing)]
    reported_at: i64,
}

/// The latest report of each agent. Live status, so it is kept in memory only,
/// and one not renewed within [`REPORT_TTL`] is gone.
static REPORTS: LazyLock<Mutex<HashMap<String, AgentReport>>> = LazyLock::new(Mutex::default);
const REPORT_TTL: Duration = Duration::from_secs(600);
/// Agents that can have a report at once, and how long a text of one may be.
const MAX_REPORTS: usize = 1000;
const MAX_TEXT: usize = 2000;

/// Drop what has expired by `now`, then run `f` on the rest.
fn with_reports<T>(now: i64, f: impl FnOnce(&mut HashMap<String, AgentReport>) -> T) -> T {
    let mut reports = REPORTS.lock().unwrap_or_else(PoisonError::into_inner);
    let cutoff = now - REPORT_TTL.as_millis() as i64;
    reports.retain(|_, report| report.reported_at >= cutoff);
    f(&mut reports)
}

/// POST /api/v1/diagnostics/agent-report — `{ ok, reportedAt }`.
async fn report_agent(Json(mut report): Json<AgentReport>) -> Response {
    if report.agent_id.is_empty() {
        return bad_request("agentId is required");
    }
    let texts = [
        Some(&report.agent_id),
        report.last_error.as_ref(),
        report.notes.as_ref(),
    ];
    if texts
        .into_iter()
        .flatten()
        .any(|text| text.len() > MAX_TEXT)
    {
        return bad_request(format!("A text may be at most {MAX_TEXT} bytes long"));
    }
    let now = chrono::Utc::now().timestamp_millis();
    report.reported_at = now;
    let kept = with_reports(now, |reports| {
        let room = reports.len() < MAX_REPORTS || reports.contains_key(&report.agent_id);
        if room {
            reports.insert(report.agent_id.clone(), report);
        }
        room
    });
    if !kept {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "Too many agents are reporting",
        );
    }
    Json(serde_json::json!({ "ok": true, "reportedAt": now })).into_response()
}

/// GET /api/v1/diagnostics/agent-report/{agentId} — `{ report }`.
async fn get_report(Path(agent_id): Path<String>) -> Response {
    let now = chrono::Utc::now().timestamp_millis();
    match with_reports(now, |reports| reports.get(&agent_id).cloned()) {
        Some(report) => Json(serde_json::json!({ "report": report })).into_response(),
        None => error(StatusCode::NOT_FOUND, "No report found for agent"),
    }
}

/// GET /api/v1/diagnostics/ping-integrations
async fn ping_integrations() -> Response {
    not_implemented("sy-core runs no integrations or MCP connections whose health it could check")
}

/// GET /api/v1/system/gpu — probe GPU hardware.
///
/// Uses sy-hwprobe (ai-hwaccel) when available, otherwise returns empty.
async fn gpu_status() -> impl IntoResponse {
    // Probe via sy-hwprobe (ai-hwaccel)
    let hw_devices = crate::hwprobe::probe_all();
    // Summed from the devices themselves: this used to read a `vramMb` field
    // they do not have, so VRAM was always 0 and local inference never viable.
    let total_vram: u64 = hw_devices.iter().map(|d| d.vram_total_mb).sum();
    let free_vram: u64 = hw_devices.iter().map(|d| d.vram_free_mb).sum();
    let tpu_count = hw_devices.iter().filter(|d| d.tpu_available).count();
    let best = hw_devices.iter().max_by_key(|d| d.vram_free_mb);
    let devices: Vec<serde_json::Value> = hw_devices
        .iter()
        .map(|d| serde_json::to_value(d).unwrap_or_default())
        .collect();

    Json(serde_json::json!({
        "available": !devices.is_empty(),
        "devices": devices,
        "totalVramMb": total_vram,
        "totalFreeVramMb": free_vram,
        "bestDevice": best,
        "localInferenceViable": free_vram >= 4096,
        "tpuCount": tpu_count,
        "tpuAvailable": tpu_count > 0,
        "source": "ai-hwaccel",
        "probedAt": chrono::Utc::now().to_rfc3339(),
    }))
}

/// GET /api/v1/system/local-models — list locally available models.
async fn local_models() -> impl IntoResponse {
    // Check Ollama for local models
    let models = match crate::net::client()
        .get(format!(
            "{}/api/tags",
            env_value("OLLAMA_HOST").unwrap_or_else(|| "http://localhost:11434".into())
        ))
        .timeout(std::time::Duration::from_secs(3))
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => {
            let data: serde_json::Value = resp.json().await.unwrap_or_default();
            data.get("models")
                .and_then(|m| m.as_array())
                .cloned()
                .unwrap_or_default()
        }
        _ => Vec::new(),
    };

    Json(serde_json::json!({
        "models": models,
        "providers": {
            "ollama": !models.is_empty(),
            "lmstudio": false,
            "localai": false,
        },
        "totalModels": models.len(),
        "probedAt": chrono::Utc::now().to_rfc3339(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_report_that_is_not_renewed_expires() {
        let report = AgentReport {
            agent_id: "expiring".into(),
            uptime: 1.0,
            task_count: None,
            last_error: None,
            memory_rss_mb: None,
            notes: None,
            reported_at: 1_000,
        };
        let held = |now: i64| with_reports(now, |reports| reports.contains_key("expiring"));
        with_reports(1_000, |reports| {
            reports.insert("expiring".into(), report);
        });
        assert!(held(601_000));
        assert!(!held(601_001));
    }
}
