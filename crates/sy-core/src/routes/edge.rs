//! Edge fleet routes — the node registry (TS `edge-fleet-routes.ts`). Nothing
//! carries work or a new binary to a node: `sy-edge` accepts neither, so
//! deploying and updating say so.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use serde::Deserialize;

use crate::db::edge::{self, EdgeNodeRow, Heartbeat, NewNode, NodeFilter, TaskRequirements};
use crate::routes::Page;
use crate::routes::respond::{
    bad_request, db_unavailable, error, internal_error, not_found, not_implemented,
};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/edge/nodes", get(list_nodes))
        .route("/api/v1/edge/nodes/register", post(register_node))
        .route("/api/v1/edge/nodes/{id}", get(get_node))
        .route("/api/v1/edge/nodes/{id}/heartbeat", post(node_heartbeat))
        .route("/api/v1/edge/nodes/{id}/status", patch(update_node_status))
        .route(
            "/api/v1/edge/nodes/{id}/decommission",
            post(decommission_node),
        )
        .route("/api/v1/edge/nodes/{id}/update", post(update_node_binary))
        .route("/api/v1/edge/route", post(route_task))
        .route(
            "/api/v1/edge/deployments",
            get(list_deployments).post(create_deployment),
        )
        .route("/api/v1/edge/deployments/{id}", get(get_deployment))
}

const NODE_STATUSES: &[&str] = &["registered", "online", "offline", "decommissioned"];

/// `{ node }`, or 404.
fn respond_with_node(result: Result<Option<EdgeNodeRow>, sqlx::Error>) -> Response {
    match result {
        Ok(Some(node)) => Json(serde_json::json!({ "node": node })).into_response(),
        Ok(None) => not_found("Edge node"),
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
struct NodeQuery {
    status: Option<String>,
    arch: Option<String>,
    /// Comma-separated; a node must carry them all.
    tags: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

/// GET /api/v1/edge/nodes — most recently seen first; `{ nodes, total }`.
async fn list_nodes(State(state): State<AppState>, Query(q): Query<NodeQuery>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let page = Page {
        limit: q.limit,
        offset: q.offset,
    };
    let tags: Option<Vec<String>> = q
        .tags
        .map(|tags| tags.split(',').map(|t| t.trim().to_string()).collect());
    let filter = NodeFilter {
        status: q.status.as_deref(),
        arch: q.arch.as_deref(),
        tags: tags.as_deref(),
    };
    match edge::list_nodes(pool, &filter, page.limit(20), page.offset()).await {
        Ok((nodes, total)) => {
            Json(serde_json::json!({ "nodes": nodes, "total": total })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

async fn get_node(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    respond_with_node(edge::get_node(pool, &id).await)
}

/// What is wrong with a node's description of itself, if anything. Nodes name
/// their architecture as Rust does, and the fleet's clients as Node.js does.
pub(crate) fn checked(mut node: NewNode) -> Result<NewNode, &'static str> {
    if node.node_id.trim().is_empty() || node.hostname.trim().is_empty() {
        return Err("nodeId and hostname are required");
    }
    if node.total_memory_mb < 0 || node.cpu_cores < 0 {
        return Err("totalMemoryMb and cpuCores cannot be negative");
    }
    node.arch = match node.arch.as_str() {
        "x86_64" => "x64".into(),
        "aarch64" => "arm64".into(),
        "arm" => "armv7".into(),
        _ => node.arch,
    };
    Ok(node)
}

/// POST /api/v1/edge/nodes/register — add a node, or refresh the one with the
/// same `nodeId`; 201 `{ node }`.
async fn register_node(State(state): State<AppState>, Json(body): Json<NewNode>) -> Response {
    let node = match checked(body) {
        Ok(node) => node,
        Err(why) => return bad_request(why),
    };
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match edge::upsert_node(pool, &node, "registered").await {
        Ok(node) => (
            StatusCode::CREATED,
            Json(serde_json::json!({ "node": node })),
        )
            .into_response(),
        Err(sqlx::Error::Database(db)) if db.is_foreign_key_violation() => {
            bad_request("peerId names no registered peer")
        }
        Err(e) => internal_error(e),
    }
}

async fn node_heartbeat(
    State(state): State<AppState>,
    Path(id): Path<String>,
    body: Option<Json<Heartbeat>>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let beat = body.map(|Json(beat)| beat).unwrap_or_default();
    respond_with_node(edge::update_node_heartbeat(pool, &id, &beat).await)
}

#[derive(Deserialize)]
struct UpdateStatus {
    #[serde(default)]
    status: String,
}

async fn update_node_status(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<UpdateStatus>,
) -> Response {
    if !NODE_STATUSES.contains(&body.status.as_str()) {
        return bad_request(format!(
            "status must be one of: {}",
            NODE_STATUSES.join(", ")
        ));
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    respond_with_node(edge::update_node_status(pool, &id, &body.status).await)
}

async fn decommission_node(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    respond_with_node(edge::update_node_status(pool, &id, "decommissioned").await)
}

/// POST /api/v1/edge/route — the online node that fits a task best.
async fn route_task(
    State(state): State<AppState>,
    Json(needs): Json<TaskRequirements>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match edge::find_best_node(pool, &needs).await {
        Ok(Some(node)) => Json(serde_json::json!({ "node": node })).into_response(),
        Ok(None) => error(StatusCode::NOT_FOUND, "No suitable edge node found"),
        Err(e) => internal_error(e),
    }
}

async fn update_node_binary() -> Response {
    not_implemented("Edge nodes cannot be updated from here: sy-edge does not install updates yet")
}

async fn create_deployment() -> Response {
    not_implemented("Nothing can be deployed: sy-edge does not accept deployments yet")
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeploymentQuery {
    node_id: Option<String>,
}

/// GET /api/v1/edge/deployments — newest first; `{ deployments, total }`.
async fn list_deployments(
    State(state): State<AppState>,
    Query(q): Query<DeploymentQuery>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match edge::list_deployments(pool, q.node_id.as_deref()).await {
        Ok(rows) => {
            Json(serde_json::json!({ "total": rows.len(), "deployments": rows })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

async fn get_deployment(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match edge::get_deployment(pool, &id).await {
        Ok(Some(row)) => Json(serde_json::json!({ "deployment": row })).into_response(),
        Ok(None) => not_found("Deployment"),
        Err(e) => internal_error(e),
    }
}
