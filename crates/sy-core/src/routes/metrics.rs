//! `GET /metrics` — Prometheus text format, for the scrape configuration and
//! alert rules in `deploy/prometheus`. Only figures this server really has:
//! an absent series is honest, a constant zero would silence an alert.

use std::fmt::Write as _;
use std::net::SocketAddr;
use std::sync::atomic::Ordering::Relaxed;

use axum::extract::{ConnectInfo, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Extension, Json, Router};

use crate::db::analytics::usage_since;
use crate::middleware::client_ip::is_private_client;
use crate::routes::analytics::start_of_today;
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/metrics", get(metrics))
        // The older path the documentation still names.
        .route("/prom/metrics", get(metrics))
}

/// Unauthenticated, as scrapers expect, and so for private peers only.
async fn metrics(
    State(state): State<AppState>,
    // Absent when the router is driven without `ConnectInfo` (tests).
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
) -> Response {
    let peer = peer.map(|Extension(ConnectInfo(addr))| addr);
    if !is_private_client(peer, &headers, state.trusted_proxies()) {
        return (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({
                "error": "Metrics are only available from a private network",
                "statusCode": 403,
            })),
        )
            .into_response();
    }
    (
        [(
            header::CONTENT_TYPE,
            "text/plain; version=0.0.4; charset=utf-8",
        )],
        render(&state).await,
    )
        .into_response()
}

async fn render(state: &AppState) -> String {
    let stats = state.request_stats();
    let db_up = state.database_up().await;
    let pool = state.db().filter(|_| db_up);
    let queue_depth = match pool {
        Some(pool) => crate::db::tasks::count_pending(pool).await.ok(),
        None => None,
    };
    let usage_today = match pool {
        Some(pool) => usage_since(pool, start_of_today()).await.ok(),
        None => None,
    };
    let chain_valid = state
        .audit()
        .and_then(|trail| trail.last_verification())
        .map(|v| f64::from(u8::from(v.valid)));

    let mut out = String::new();
    let mut metric = |name: &str, kind: &str, help: &str, value: Option<f64>| {
        if let Some(value) = value {
            let name = format!("secureyeoman_{name}");
            let _ = write!(
                out,
                "# HELP {name} {help}\n# TYPE {name} {kind}\n{name} {value}\n"
            );
        }
    };
    let count = |n: &std::sync::atomic::AtomicU64| Some(n.load(Relaxed) as f64);
    metric(
        "api_calls_total",
        "counter",
        "API requests answered.",
        count(&stats.calls),
    );
    metric(
        "api_errors_total",
        "counter",
        "API requests answered with a server error (5xx).",
        count(&stats.errors),
    );
    metric(
        "api_latency_avg_ms",
        "gauge",
        "Mean time to answer an API request since the server started.",
        stats.latency_avg_ms(),
    );
    metric(
        "auth_failures_total",
        "counter",
        "API requests refused for bad or missing credentials (401).",
        count(&stats.auth_failures),
    );
    metric(
        "rate_limit_hits_total",
        "counter",
        "API requests refused as too many (429).",
        count(&stats.rate_limited),
    );
    metric(
        "memory_used_mb",
        "gauge",
        "Resident memory of the server process.",
        resident_memory_mb(),
    );
    metric(
        "tasks_queue_depth",
        "gauge",
        "Tasks waiting to run.",
        queue_depth.map(|n| n as f64),
    );
    metric(
        "tokens_used_today",
        "gauge",
        "Tokens the models used since midnight UTC.",
        usage_today.map(|(tokens, _)| tokens as f64),
    );
    metric(
        "cost_usd_today",
        "gauge",
        "What the models cost since midnight UTC, in USD.",
        usage_today.map(|(_, cost)| cost),
    );
    metric(
        "audit_chain_valid",
        "gauge",
        "Whether the audit chain passed its last verification.",
        chain_valid,
    );
    metric(
        "database_up",
        "gauge",
        "Whether the database answers.",
        Some(f64::from(u8::from(db_up))),
    );
    out
}

/// `VmRSS` of this process; only Linux has it.
fn resident_memory_mb() -> Option<f64> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    let kb: f64 = status
        .lines()
        .find_map(|line| line.strip_prefix("VmRSS:"))?
        .split_whitespace()
        .next()?
        .parse()
        .ok()?;
    Some((kb / 1024.0 * 10.0).round() / 10.0)
}
