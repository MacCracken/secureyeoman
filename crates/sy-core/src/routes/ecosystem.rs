//! Ecosystem routes — the sibling services SecureYeoman can work with, their
//! health, and whether each is in use.
//!
//! The registry is static; what a probe found lives in memory, as it did in
//! the TS gateway, so every service starts out disconnected after a restart.

use std::collections::BTreeMap;
use std::sync::{PoisonError, RwLock, RwLockReadGuard, RwLockWriteGuard};
use std::time::{Duration, Instant};

use axum::extract::Path;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Serialize;
use serde_json::{Value, json};

use crate::routes::respond::{error, not_found, not_implemented};
use crate::state::AppState;
use crate::types::config::env_value;

/// An accepted connection that never answers counts as unreachable.
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/ecosystem/services", get(list_services))
        .route("/api/v1/ecosystem/services/{id}", get(get_service))
        .route(
            "/api/v1/ecosystem/services/{id}/enable",
            post(enable_service),
        )
        .route(
            "/api/v1/ecosystem/services/{id}/disable",
            post(disable_service),
        )
        .route("/api/v1/ecosystem/services/{id}/probe", post(probe_service))
        .route(
            "/api/v1/ecosystem/services/agnos/sandbox-profiles",
            get(agnos_sandbox_profiles),
        )
}

struct Service {
    id: &'static str,
    display_name: &'static str,
    description: &'static str,
    url_env: &'static str,
    default_url: &'static str,
    health_path: &'static str,
    required_secrets: &'static [&'static str],
}

const SERVICES: &[Service] = &[
    Service {
        id: "agnostic",
        display_name: "Agnostic Agentic System",
        description: "Multi-agent orchestration platform — autonomous task execution, code generation, research, security auditing, and custom agent workflows",
        url_env: "AGNOSTIC_URL",
        default_url: "http://127.0.0.1:8000",
        health_path: "/health",
        required_secrets: &["AGNOSTIC_API_KEY", "AGNOSTIC_WEBHOOK_SECRET"],
    },
    Service {
        id: "agnos",
        display_name: "AGNOS Runtime",
        description: "Agent runtime with LLM gateway and policy enforcement",
        url_env: "AGNOS_RUNTIME_URL",
        default_url: "http://127.0.0.1:8090",
        health_path: "/v1/health",
        required_secrets: &["AGNOS_GATEWAY_API_KEY", "AGNOS_RUNTIME_API_KEY"],
    },
    Service {
        id: "daimon",
        display_name: "Daimon Agent Orchestrator",
        description: "Agent lifecycle management, per-agent memory, vector search, RAG pipeline, task scheduling, and federation",
        url_env: "DAIMON_URL",
        default_url: "http://127.0.0.1:8090",
        health_path: "/v1/health",
        required_secrets: &[],
    },
    Service {
        id: "ifran",
        display_name: "Ifran LLM Controller",
        description: "Local LLM model management, inference, and training job orchestration",
        url_env: "IFRAN_API_URL",
        default_url: "http://127.0.0.1:8420",
        health_path: "/health",
        required_secrets: &[],
    },
    Service {
        id: "delta",
        display_name: "Delta Code Forge",
        description: "Self-hosted git hosting, CI/CD pipelines, and artifact registry",
        url_env: "DELTA_URL",
        default_url: "http://127.0.0.1:8070",
        health_path: "/health",
        required_secrets: &["DELTA_API_TOKEN"],
    },
    Service {
        id: "bullshift",
        display_name: "BullShift Trading",
        description: "Algorithmic trading platform with portfolio management and market analysis",
        url_env: "BULLSHIFT_API_URL",
        default_url: "http://127.0.0.1:8787",
        health_path: "/health",
        required_secrets: &[],
    },
    Service {
        id: "photisnadi",
        display_name: "Photisnadi",
        description: "Kanban task management with daily rituals and focus tracking",
        url_env: "PHOTISNADI_URL",
        default_url: "http://127.0.0.1:8080",
        health_path: "/api/v1/health",
        required_secrets: &["PHOTISNADI_SUPABASE_URL", "PHOTISNADI_SUPABASE_KEY"],
    },
    Service {
        id: "aequi",
        display_name: "Aequi Accounting",
        description: "Self-employed accounting platform with double-entry bookkeeping and tax automation",
        url_env: "AEQUI_URL",
        default_url: "http://127.0.0.1:8060",
        health_path: "/health",
        required_secrets: &[],
    },
    Service {
        id: "shruti",
        display_name: "Shruti DAW",
        description: "Rust-native digital audio workstation with AI-assisted music production, mixing, and analysis",
        url_env: "SHRUTI_URL",
        default_url: "http://127.0.0.1:8050",
        health_path: "/health",
        required_secrets: &["SHRUTI_API_KEY"],
    },
    Service {
        id: "rasa",
        display_name: "Rasa Image Editor",
        description: "AI-native image editor with GPU-accelerated rendering, generative AI, and MCP tool integration. Stdio MCP transport — register rasa-mcp binary path via MCP server config.",
        url_env: "RASA_MCP_PATH",
        default_url: "stdio://rasa-mcp",
        health_path: "",
        required_secrets: &[],
    },
    Service {
        id: "mneme",
        display_name: "Mneme Knowledge Base",
        description: "AI-native personal knowledge base with semantic search, auto-linking, and RAG over personal documents",
        url_env: "MNEME_URL",
        default_url: "http://127.0.0.1:3838",
        health_path: "/health",
        required_secrets: &[],
    },
    Service {
        id: "edge",
        display_name: "Edge Fleet",
        description: "IoT/edge node fleet management with OTA updates, deployments, and health monitoring",
        url_env: "SECUREYEOMAN_EDGE_HUB_URL",
        default_url: "http://127.0.0.1:0",
        health_path: "/health",
        required_secrets: &[],
    },
];

#[derive(Clone, Copy, Default, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Status {
    #[default]
    Disconnected,
    Connected,
    Unreachable,
}

#[derive(Clone, Default)]
struct Probe {
    status: Status,
    enabled: bool,
    last_probe_at: Option<i64>,
    last_probe_latency_ms: Option<u64>,
    error: Option<String>,
}

static STATE: RwLock<BTreeMap<&'static str, Probe>> = RwLock::new(BTreeMap::new());

fn read() -> RwLockReadGuard<'static, BTreeMap<&'static str, Probe>> {
    STATE.read().unwrap_or_else(PoisonError::into_inner)
}

fn write() -> RwLockWriteGuard<'static, BTreeMap<&'static str, Probe>> {
    STATE.write().unwrap_or_else(PoisonError::into_inner)
}

impl Service {
    fn find(id: &str) -> Option<&'static Service> {
        SERVICES.iter().find(|s| s.id == id)
    }

    fn url(&self) -> String {
        env_value(self.url_env).map_or_else(
            || self.default_url.to_string(),
            |u| u.trim_end_matches('/').to_string(),
        )
    }

    fn missing_secrets(&self) -> Vec<&'static str> {
        self.required_secrets
            .iter()
            .copied()
            .filter(|s| env_value(s).is_none())
            .collect()
    }

    fn info(&self) -> Value {
        let state = read().get(self.id).cloned().unwrap_or_default();
        let url = self.url();
        json!({
            "id": self.id,
            "displayName": self.display_name,
            "description": self.description,
            "healthUrl": format!("{url}{}", self.health_path),
            "url": url,
            "status": state.status,
            "enabled": state.enabled,
            "lastProbeAt": state.last_probe_at,
            "lastProbeLatencyMs": state.last_probe_latency_ms,
            "error": state.error,
            "requiredSecrets": self.required_secrets,
            "secretsProvisioned": self.missing_secrets().is_empty(),
        })
    }

    /// Ask the service's health endpoint, and remember what came of it.
    /// Reaching a service that is not enabled leaves it disconnected.
    async fn probe(&self) -> bool {
        let started = Instant::now();
        let answer = crate::net::client()
            .get(format!("{}{}", self.url(), self.health_path))
            .timeout(PROBE_TIMEOUT)
            .send()
            .await;
        let failure = match answer {
            Ok(r) if r.status().is_success() => None,
            Ok(r) => Some(format!("Health check returned {}", r.status().as_u16())),
            Err(e) if e.is_timeout() => Some("Health check timed out".to_string()),
            Err(e) => Some(e.without_url().to_string()),
        };
        let reached = failure.is_none();
        let mut states = write();
        let state = states.entry(self.id).or_default();
        state.last_probe_at = Some(chrono::Utc::now().timestamp_millis());
        state.last_probe_latency_ms = Some(started.elapsed().as_millis() as u64);
        state.error = failure;
        state.status = match (reached, state.enabled) {
            (false, _) => Status::Unreachable,
            (true, true) => Status::Connected,
            (true, false) => Status::Disconnected,
        };
        reached
    }
}

async fn list_services() -> Response {
    let services: Vec<Value> = SERVICES.iter().map(Service::info).collect();
    Json(json!({ "services": services })).into_response()
}

async fn get_service(Path(id): Path<String>) -> Response {
    match Service::find(&id) {
        Some(service) => Json(service.info()).into_response(),
        None => not_found("Ecosystem service"),
    }
}

/// POST /ecosystem/services/{id}/probe — the outcome is in the answer; an
/// unreachable service is not a failed request.
async fn probe_service(Path(id): Path<String>) -> Response {
    let Some(service) = Service::find(&id) else {
        return not_found("Ecosystem service");
    };
    service.probe().await;
    Json(service.info()).into_response()
}

/// POST /ecosystem/services/{id}/enable. The TS gateway made up missing keys
/// and kept them in its secrets store; here they have to be configured.
async fn enable_service(Path(id): Path<String>) -> Response {
    let Some(service) = Service::find(&id) else {
        return not_found("Ecosystem service");
    };
    if !service.probe().await {
        return (
            StatusCode::BAD_GATEWAY,
            Json(json!({
                "error": format!("Service {id} is unreachable"),
                "service": service.info(),
            })),
        )
            .into_response();
    }
    let missing = service.missing_secrets();
    if !missing.is_empty() {
        return not_implemented(&format!(
            "sy-core does not generate integration keys. Set {} for sy-core and for {}, restart, and enable it again.",
            missing.join(" and "),
            service.display_name
        ));
    }
    {
        let mut states = write();
        let state = states.entry(service.id).or_default();
        state.enabled = true;
        state.status = Status::Connected;
    }
    Json(service.info()).into_response()
}

/// POST /ecosystem/services/{id}/disable. Configured keys stay where they are.
async fn disable_service(Path(id): Path<String>) -> Response {
    let Some(service) = Service::find(&id) else {
        return not_found("Ecosystem service");
    };
    {
        let mut states = write();
        let state = states.entry(service.id).or_default();
        state.enabled = false;
        state.status = Status::Disconnected;
        state.error = None;
    }
    Json(service.info()).into_response()
}

/// GET /ecosystem/services/agnos/sandbox-profiles — what the AGNOS runtime
/// offers, once it is connected.
async fn agnos_sandbox_profiles() -> Response {
    let status = read().get("agnos").map(|s| s.status).unwrap_or_default();
    if status != Status::Connected {
        return Json(json!({ "profiles": [], "status": status })).into_response();
    }
    match fetch_agnos_profiles().await {
        Ok(profiles) => Json(json!({ "profiles": profiles })).into_response(),
        Err(e) => error(
            StatusCode::BAD_GATEWAY,
            format!("Failed to fetch sandbox profiles: {}", e.without_url()),
        ),
    }
}

async fn fetch_agnos_profiles() -> Result<Vec<Value>, reqwest::Error> {
    let base = Service::find("agnos").map(Service::url).unwrap_or_default();
    let mut request = crate::net::client()
        .get(format!("{base}/v1/sandbox/profiles/list"))
        .timeout(Duration::from_secs(10));
    if let Some(key) = env_value("AGNOS_RUNTIME_API_KEY") {
        request = request.header("X-API-Key", key);
    }
    let answer: Value = request.send().await?.error_for_status()?.json().await?;
    Ok(answer["profiles"]
        .as_array()
        .into_iter()
        .flatten()
        .map(agnos_profile)
        .collect())
}

fn agnos_profile(p: &Value) -> Value {
    json!({
        "id": p["preset"],
        "name": p["preset"],
        "description": p["app_specific"].as_bool().unwrap_or(false).then_some("App-specific profile"),
        "seccomp": p["seccomp_mode"].as_str().is_some_and(|m| m != "none"),
        "landlock": p["landlock_rules_count"].as_i64().unwrap_or(0) > 0,
        "networkEnabled": p["network_enabled"],
        "allowProcessSpawn": p["allow_process_spawn"],
        "maxMemoryMb": p["max_memory_mb"],
        "allowedHosts": p["allowed_hosts"],
    })
}
