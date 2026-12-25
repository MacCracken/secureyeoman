//! Health probes. `/health` and `/health/live` answer 200 as long as the
//! process does; `/health/ready` answers 503 while the database is down.

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;

use crate::state::AppState;

/// The current state of what the server depends on.
async fn report(state: &AppState) -> (bool, serde_json::Value) {
    let db_ok = state.database_up().await;
    let tls_enabled = std::env::var("TLS_TERMINATED_BY_PROXY")
        .map(|v| v == "true")
        .unwrap_or(false);
    // TLS on LAN = treat as secured (same "public" label as a true public deployment).
    let network_mode = if tls_enabled {
        "public"
    } else if state.config().host == "0.0.0.0" {
        "lan"
    } else {
        "local"
    };

    let body = serde_json::json!({
        "status": if db_ok { "ok" } else { "degraded" },
        "version": state.version(),
        // Milliseconds, the field clients read.
        "uptime": (state.uptime_seconds() * 1000.0) as u64,
        "uptimeSeconds": state.uptime_seconds(),
        "environment": state.config().environment,
        "networkMode": network_mode,
        "checks": {
            "database": db_ok,
            // The last verification of the audit chain (one runs at boot);
            // until it reports, the database being up is all that is known.
            "auditChain": state
                .audit()
                .and_then(|trail| trail.last_verification())
                .map_or(db_ok, |v| db_ok && v.valid),
        },
    });
    (db_ok, body)
}

/// GET /health — 200 even when degraded: container liveness checks point here,
/// and restarting the server does not bring its database back.
pub async fn health(State(state): State<AppState>) -> Json<serde_json::Value> {
    Json(report(&state).await.1)
}

/// GET /health/live — the process answers.
pub async fn live() -> Json<serde_json::Value> {
    Json(serde_json::json!({ "status": "ok" }))
}

/// GET /health/ready — whether to send traffic here: 503 without a database.
pub async fn ready(State(state): State<AppState>) -> (StatusCode, Json<serde_json::Value>) {
    let (db_ok, body) = report(&state).await;
    let status = if db_ok {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    (status, Json(body))
}
