//! Sandbox routes — the isolation this host's kernel offers, and the scan
//! history the TS gateway recorded (`sandbox.scan_history`).
//!
//! This server neither runs code in a sandbox nor scans artifacts, so it
//! reports no active technology and answers 501 to anything that would need
//! either. The sandbox that does run code is sy-edge's own.

use axum::extract::{Path, Query, State};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde_json::json;

use crate::db::sandbox::{self, ScanFilter};
use crate::routes::Page;
use crate::routes::respond::{db_unavailable, internal_error, not_found, not_implemented};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/sandbox/status", get(status))
        .route("/api/v1/sandbox/capabilities", get(capabilities))
        .route("/api/v1/sandbox/health", get(health))
        .route("/api/v1/sandbox/config", axum::routing::patch(no_sandbox))
        .route("/api/v1/sandbox/scans", get(list_scans))
        .route("/api/v1/sandbox/scans/stats", get(scan_stats))
        .route("/api/v1/sandbox/scans/{id}", get(get_scan))
        .route("/api/v1/sandbox/scan", post(no_scanner))
        .route("/api/v1/sandbox/quarantine", get(no_scanner))
        .route("/api/v1/sandbox/quarantine/{id}", delete(no_scanner))
        .route("/api/v1/sandbox/quarantine/{id}/approve", post(no_scanner))
        .route("/api/v1/sandbox/policy", get(policy).put(no_scanner))
        .route("/api/v1/sandbox/threats", get(threats))
}

/// The TS `SANDBOX_STRENGTH` of a Landlock sandbox.
const LANDLOCK_STRENGTH: u8 = 50;

/// GET /api/v1/sandbox/status — no sandbox is active; `capabilities` is what
/// the kernel supports.
async fn status() -> Response {
    let caps = crate::sandbox::detect_capabilities();
    Json(json!({
        "enabled": false,
        "technology": "none",
        "sandboxType": "NoopSandbox",
        "strength": 0,
        "capabilities": {
            "landlock": caps.landlock_available,
            "landlockAbi": caps.landlock_abi,
            "seccomp": caps.seccomp_available,
            "namespaces": caps.namespaces_available,
            "cgroupV2": caps.cgroup_v2,
            "platform": std::env::consts::OS,
        },
    }))
    .into_response()
}

/// GET /api/v1/sandbox/capabilities — the technology detected here, whether
/// or not anything uses it.
async fn capabilities() -> Response {
    let landlock = crate::sandbox::landlock::is_available();
    let missing: &[&str] = if landlock {
        &[]
    } else {
        &["Kernel 5.13+ with Landlock"]
    };
    Json(json!({
        "technologies": [{
            "technology": "landlock",
            "available": landlock,
            "strength": LANDLOCK_STRENGTH,
            "missingPrerequisites": missing,
            "installHint": "",
        }],
        "activeTechnology": "none",
        "activeStrength": 0,
    }))
    .into_response()
}

/// GET /api/v1/sandbox/health — healthy when the kernel offers what a
/// sandbox needs here: Landlock and seccomp.
async fn health() -> Response {
    let started = std::time::Instant::now();
    let caps = crate::sandbox::detect_capabilities();
    let missing: Vec<&str> = [
        ("Landlock", caps.landlock_available),
        ("seccomp", caps.seccomp_available),
    ]
    .into_iter()
    .filter_map(|(name, available)| (!available).then_some(name))
    .collect();
    Json(json!({
        "healthy": missing.is_empty(),
        "technology": "none",
        "lastChecked": chrono::Utc::now().to_rfc3339(),
        "checkDurationMs": started.elapsed().as_millis() as u64,
        "error": (!missing.is_empty())
            .then(|| format!("This kernel does not offer {}", missing.join(" or "))),
    }))
    .into_response()
}

async fn no_sandbox() -> Response {
    not_implemented("This server does not run code in a sandbox, so there is none to configure")
}

async fn no_scanner() -> Response {
    not_implemented(
        "Artifact scanning is not implemented in this server: nothing is scanned or quarantined",
    )
}

/// GET /api/v1/sandbox/policy — `{ policy }`: scanning is off.
async fn policy() -> Response {
    Json(json!({ "policy": { "enabled": false } })).into_response()
}

/// GET /api/v1/sandbox/threats — the patterns scans look for: none, without
/// a scanner.
async fn threats() -> Response {
    Json(json!({ "patternCount": 0, "categories": [], "stages": [], "patterns": [] }))
        .into_response()
}

/// GET /api/v1/sandbox/scans — newest first; `?verdict=`, `sourceContext`,
/// `personalityId`, `from` and `to` (Unix ms) filter. TS named the list
/// `items`; the dashboard reads `rows`.
async fn list_scans(
    State(state): State<AppState>,
    Query(filter): Query<ScanFilter>,
    Query(page): Query<Page>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match sandbox::list_scans(pool, &filter, page.limit(50), page.offset()).await {
        Ok((rows, total)) => {
            Json(json!({ "rows": rows, "items": rows, "total": total })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/sandbox/scans/stats — `{ stats }`.
async fn scan_stats(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match sandbox::scan_stats(pool).await {
        Ok(stats) => Json(json!({ "stats": stats })).into_response(),
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/sandbox/scans/{id} — `{ record }`.
async fn get_scan(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match sandbox::get_scan(pool, &id).await {
        Ok(Some(record)) => Json(json!({ "record": record })).into_response(),
        Ok(None) => not_found("Scan record"),
        Err(e) => internal_error(e),
    }
}
