//! Code forge routes — connections to GitHub, GitLab, Bitbucket, Gitea and
//! Delta, and their repositories, pull requests and pipelines in one shape
//! (see `forge_provider`). Connections live in memory, as they did in
//! the TS gateway: adding one again after a restart is up to the admin, except
//! for the Delta that `DELTA_URL` names.

use std::collections::BTreeMap;
use std::sync::{LazyLock, PoisonError, RwLock};

use axum::extract::{Path, Query};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::json;

use super::forge_provider::{Connection, ForgeError, ForgeResult, Repo, wrap};
use crate::routes::respond::{bad_request, error, not_found};
use crate::state::AppState;
use crate::types::config::env_value;

/// A std lock, whose guard cannot be held across an upstream call.
static FORGES: LazyLock<RwLock<BTreeMap<String, Connection>>> =
    LazyLock::new(|| RwLock::new(configured()));

/// The Delta forge of `DELTA_URL` and `DELTA_API_TOKEN`, when set.
fn configured() -> BTreeMap<String, Connection> {
    let Some(url) = env_value("DELTA_URL") else {
        return BTreeMap::new();
    };
    match Connection::new("delta", &url, env_value("DELTA_API_TOKEN")) {
        Ok(delta) => BTreeMap::from([(delta.key.clone(), delta)]),
        Err(reason) => {
            tracing::warn!("DELTA_URL is not used as a forge: {reason}");
            BTreeMap::new()
        }
    }
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/forge/connections",
            get(list_connections).post(add_connection),
        )
        .route("/api/v1/forge/connections/{key}", delete(remove_connection))
        .route("/api/v1/forge/{key}/health", get(health))
        .route("/api/v1/forge/{key}/repos", get(list_repos))
        .route("/api/v1/forge/{key}/repos/{owner}/{name}", get(get_repo))
        .route(
            "/api/v1/forge/{key}/repos/{owner}/{name}/branches",
            get(list_branches),
        )
        .route(
            "/api/v1/forge/{key}/repos/{owner}/{name}/pulls",
            get(list_pulls),
        )
        .route(
            "/api/v1/forge/{key}/repos/{owner}/{name}/pulls/{number}",
            get(get_pull),
        )
        .route(
            "/api/v1/forge/{key}/repos/{owner}/{name}/releases",
            get(list_releases),
        )
        .route(
            "/api/v1/forge/{key}/repos/{owner}/{name}/pipelines",
            get(list_pipelines),
        )
        .route(
            "/api/v1/forge/{key}/repos/{owner}/{name}/pipelines/trigger",
            post(trigger_pipeline),
        )
        .route(
            "/api/v1/forge/{key}/repos/{owner}/{name}/pipelines/{id}/cancel",
            post(cancel_pipeline),
        )
}

fn connection(key: &str) -> ForgeResult<Connection> {
    FORGES
        .read()
        .unwrap_or_else(PoisonError::into_inner)
        .get(key)
        .cloned()
        .ok_or(ForgeError::NotFound)
}

/// `{key}`, `{owner}` and `{name}` of a path.
fn target((key, owner, name): (String, String, String)) -> ForgeResult<(Connection, Repo)> {
    Ok((connection(&key)?, Repo::new(owner, name)?))
}

// ── Connections ──────────────────────────────────────────────────────────

/// GET /api/v1/forge/connections — `{ connections }`, without tokens.
async fn list_connections() -> Response {
    let forges = FORGES.read().unwrap_or_else(PoisonError::into_inner);
    let connections: Vec<_> = forges.values().map(Connection::to_json).collect();
    Json(json!({ "connections": connections })).into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AddConnectionRequest {
    #[serde(default)]
    provider: String,
    #[serde(default)]
    base_url: String,
    token: Option<String>,
}

/// POST /api/v1/forge/connections — `201 { key, provider, baseUrl }`; 409
/// when the forge is connected already.
async fn add_connection(Json(body): Json<AddConnectionRequest>) -> Response {
    let connection = match Connection::new(&body.provider, &body.base_url, body.token) {
        Ok(connection) => connection,
        Err(message) => return bad_request(message),
    };
    let mut forges = FORGES.write().unwrap_or_else(PoisonError::into_inner);
    if forges.contains_key(&connection.key) {
        return error(
            StatusCode::CONFLICT,
            format!("Forge connection already exists: {}", connection.key),
        );
    }
    let added = connection.to_json();
    forges.insert(connection.key.clone(), connection);
    (StatusCode::CREATED, Json(added)).into_response()
}

/// DELETE /api/v1/forge/connections/{key} — 204, or 404.
async fn remove_connection(Path(key): Path<String>) -> Response {
    let mut forges = FORGES.write().unwrap_or_else(PoisonError::into_inner);
    match forges.remove(&key) {
        Some(_) => StatusCode::NO_CONTENT.into_response(),
        None => not_found("Forge connection"),
    }
}

/// GET /api/v1/forge/{key}/health — `{ healthy }`.
async fn health(Path(key): Path<String>) -> ForgeResult<Response> {
    let healthy = connection(&key)?.health().await;
    Ok(Json(json!({ "healthy": healthy })).into_response())
}

// ── Repositories ─────────────────────────────────────────────────────────

/// GET /api/v1/forge/{key}/repos — `{ repos }`.
async fn list_repos(Path(key): Path<String>) -> ForgeResult<Response> {
    Ok(wrap("repos", connection(&key)?.repos().await))
}

/// GET /api/v1/forge/{key}/repos/{owner}/{name} — the repository.
async fn get_repo(Path(path): Path<(String, String, String)>) -> ForgeResult<Response> {
    let (forge, repo) = target(path)?;
    Ok(Json(forge.repo(&repo).await?).into_response())
}

#[derive(Deserialize)]
struct PullsQuery {
    state: Option<String>,
}

/// GET .../pulls — `{ pulls }`, `?state=` open, closed or all.
async fn list_pulls(
    Path(path): Path<(String, String, String)>,
    Query(q): Query<PullsQuery>,
) -> ForgeResult<Response> {
    let (forge, repo) = target(path)?;
    Ok(wrap("pulls", forge.pulls(&repo, q.state.as_deref()).await))
}

/// GET .../pulls/{number} — the pull request.
async fn get_pull(
    Path((key, owner, name, number)): Path<(String, String, String, String)>,
) -> ForgeResult<Response> {
    let (forge, repo) = target((key, owner, name))?;
    let Ok(number) = number.parse() else {
        return Ok(bad_request("Invalid pull request number"));
    };
    Ok(Json(forge.pull(&repo, number).await?).into_response())
}

/// GET .../branches — `{ branches }`.
async fn list_branches(Path(path): Path<(String, String, String)>) -> ForgeResult<Response> {
    let (forge, repo) = target(path)?;
    Ok(wrap("branches", forge.branches(&repo).await))
}

/// GET .../releases — `{ releases }`.
async fn list_releases(Path(path): Path<(String, String, String)>) -> ForgeResult<Response> {
    let (forge, repo) = target(path)?;
    Ok(wrap("releases", forge.releases(&repo).await))
}

// ── Pipelines ────────────────────────────────────────────────────────────

/// GET .../pipelines — `{ pipelines }`, newest first.
async fn list_pipelines(Path(path): Path<(String, String, String)>) -> ForgeResult<Response> {
    let (forge, repo) = target(path)?;
    Ok(wrap("pipelines", forge.pipelines(&repo).await))
}

#[derive(Deserialize)]
struct TriggerRequest {
    #[serde(default)]
    r#ref: String,
}

/// POST .../pipelines/trigger — `{ ref }`; the pipeline started.
async fn trigger_pipeline(
    Path(path): Path<(String, String, String)>,
    Json(body): Json<TriggerRequest>,
) -> ForgeResult<Response> {
    let (forge, repo) = target(path)?;
    if body.r#ref.trim().is_empty() {
        return Ok(bad_request("ref is required"));
    }
    Ok(Json(forge.trigger(&repo, &body.r#ref).await?).into_response())
}

/// POST .../pipelines/{id}/cancel — 204.
async fn cancel_pipeline(
    Path((key, owner, name, id)): Path<(String, String, String, String)>,
) -> ForgeResult<Response> {
    let (forge, repo) = target((key, owner, name))?;
    forge.cancel(&repo, &id).await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}
