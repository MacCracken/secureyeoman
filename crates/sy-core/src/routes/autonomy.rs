//! Autonomy routes — level overview, audit runs and emergency stop, as the TS
//! `security/autonomy-routes.ts`.

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use serde::Deserialize;

use crate::db::autonomy;
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/autonomy/overview", get(overview))
        .route("/api/v1/autonomy/audits", get(list_audits))
        .route("/api/v1/autonomy/audits", post(create_audit))
        .route("/api/v1/autonomy/audits/{id}", get(get_audit))
        .route(
            "/api/v1/autonomy/audits/{id}/finalize",
            post(finalize_audit),
        )
        .route(
            "/api/v1/autonomy/audits/{id}/items/{itemId}",
            put(update_audit_item),
        )
        // The whole prefix is unmapped in RBAC, so admin only (as TS required).
        .route(
            "/api/v1/autonomy/emergency-stop/{type}/{id}",
            post(emergency_stop),
        )
}

fn error(status: StatusCode, message: &str) -> Response {
    (status, Json(serde_json::json!({ "error": message }))).into_response()
}

fn no_database() -> Response {
    error(StatusCode::SERVICE_UNAVAILABLE, "Database not available")
}

fn internal(e: sqlx::Error) -> Response {
    tracing::error!(error = %e, "autonomy query failed");
    error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
}

/// `{ run }`, or 404 with `missing`.
fn run_or_404(
    result: Result<Option<autonomy::AuditRunRow>, sqlx::Error>,
    missing: &str,
) -> Response {
    match result {
        Ok(Some(run)) => Json(serde_json::json!({ "run": run })).into_response(),
        Ok(None) => error(StatusCode::NOT_FOUND, missing),
        Err(e) => internal(e),
    }
}

/// GET /api/v1/autonomy/overview — the enabled skills and workflows by
/// autonomy level; `{ overview: { byLevel, totals } }`.
async fn overview(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return no_database();
    };
    let items = match autonomy::overview_items(pool).await {
        Ok(items) => items,
        Err(e) => return internal(e),
    };
    let mut by_level = serde_json::Map::new();
    let mut totals = serde_json::Map::new();
    for level in ["L1", "L2", "L3", "L4", "L5"] {
        let of_level: Vec<_> = items.iter().filter(|i| i.autonomy_level == level).collect();
        totals.insert(level.into(), serde_json::json!(of_level.len()));
        by_level.insert(level.into(), serde_json::json!(of_level));
    }
    Json(serde_json::json!({ "overview": { "byLevel": by_level, "totals": totals } }))
        .into_response()
}

/// GET /api/v1/autonomy/audits — `{ runs }`, newest first.
async fn list_audits(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return no_database();
    };
    match autonomy::list_audits(pool).await {
        Ok(runs) => Json(serde_json::json!({ "runs": runs })).into_response(),
        Err(e) => internal(e),
    }
}

/// GET /api/v1/autonomy/audits/{id} — `{ run }`.
async fn get_audit(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return no_database();
    };
    run_or_404(autonomy::get_audit(pool, &id).await, "Audit run not found")
}

/// POST /api/v1/autonomy/audits/{id}/finalize — complete a run and write its
/// report; `{ run }`.
async fn finalize_audit(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return no_database();
    };
    run_or_404(
        autonomy::finalize_audit(pool, &id).await,
        "Audit run not found",
    )
}

#[derive(Deserialize)]
struct CreateAuditRequest {
    #[serde(default)]
    name: String,
}

#[derive(Deserialize)]
struct UpdateAuditItemRequest {
    status: String,
    #[serde(default)]
    note: String,
}

/// PUT /api/v1/autonomy/audits/{id}/items/{itemId} — answer one checklist
/// item; `{ run }`.
async fn update_audit_item(
    State(state): State<AppState>,
    Path((id, item_id)): Path<(String, String)>,
    Json(body): Json<UpdateAuditItemRequest>,
) -> Response {
    if !autonomy::ITEM_STATUSES.contains(&body.status.as_str()) {
        return error(
            StatusCode::BAD_REQUEST,
            "status must be pending, pass, fail or deferred",
        );
    }
    let Some(pool) = state.db() else {
        return no_database();
    };
    run_or_404(
        autonomy::update_audit_item(pool, &id, &item_id, &body.status, &body.note).await,
        "Audit run or item not found",
    )
}

/// POST /api/v1/autonomy/audits — start an audit run; `201 { run }`.
async fn create_audit(
    State(state): State<AppState>,
    auth: Option<axum::Extension<crate::auth::middleware::AuthContext>>,
    Json(body): Json<CreateAuditRequest>,
) -> Response {
    let name = body.name.trim();
    if name.is_empty() {
        return error(StatusCode::BAD_REQUEST, "name is required");
    }
    let Some(pool) = state.db() else {
        return no_database();
    };
    let id = uuid::Uuid::now_v7().to_string();
    let actor = auth.map(|axum::Extension(a)| a.user_id);
    match autonomy::create_audit(pool, &id, name, actor.as_deref()).await {
        Ok(run) => (StatusCode::CREATED, Json(serde_json::json!({ "run": run }))).into_response(),
        Err(e) => internal(e),
    }
}

/// POST /api/v1/autonomy/emergency-stop/{type}/{id} — stop a skill or a
/// workflow now (TS `emergencyStop`): the skill is disabled; the workflow is
/// disabled and its pending and running runs are cancelled. It used to read
/// the type and id as an agent and a reason, and answer "stopped" without
/// stopping anything.
async fn emergency_stop(
    State(state): State<AppState>,
    auth: Option<axum::Extension<crate::auth::middleware::AuthContext>>,
    Path((kind, id)): Path<(String, String)>,
) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    let stopped = match kind.as_str() {
        "skill" => crate::db::skills::set_enabled(pool, &id, false)
            .await
            .map(|row| row.is_some()),
        "workflow" => match uuid::Uuid::parse_str(&id) {
            Ok(workflow_id) => {
                crate::routes::workflow::emergency_stop_workflow(pool, workflow_id).await
            }
            Err(_) => Ok(false),
        },
        _ => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({"error": "type must be skill or workflow"})),
            )
                .into_response();
        }
    };
    match stopped {
        Ok(true) => {
            let mut entry = crate::db::audit::NewAuditEntry::new(
                "autonomy_emergency_stop",
                "warn",
                &format!("Emergency stop activated for {kind} {id}"),
            );
            let actor = auth.map(|axum::Extension(a)| a.user_id);
            entry.metadata = Some(serde_json::json!({
                "type": kind, "targetId": id, "actorId": actor,
            }));
            entry.user_id = actor;
            state.audit_event(entry);
            Json(serde_json::json!({ "success": true, "type": kind, "id": id })).into_response()
        }
        Ok(false) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({"error": format!("{kind} not found")})),
        )
            .into_response(),
        Err(e) => {
            tracing::error!(error = %e, "emergency stop failed");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({"error": "Internal server error"})),
            )
                .into_response()
        }
    }
}
