//! Policy-as-code routes — the compiled bundles and their deployments.
//!
//! Reading them is ported. Syncing from git, deploying, rolling back and
//! evaluating need the git checkout and the OPA client of the TS gateway,
//! which sy-core lacks, so those answer 501.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::json;

use crate::db::policy_as_code;
use crate::routes::Page;
use crate::routes::respond::{db_unavailable, internal_error, not_found, not_implemented};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/policy-as-code/bundles", get(list_bundles))
        .route(
            "/api/v1/policy-as-code/bundles/{id}",
            get(get_bundle).delete(delete_bundle),
        )
        .route("/api/v1/policy-as-code/bundles/{id}/deploy", post(no_opa))
        .route("/api/v1/policy-as-code/deployments", get(list_deployments))
        .route("/api/v1/policy-as-code/rollback", post(no_opa))
        .route("/api/v1/policy-as-code/evaluate", post(no_opa))
        .route("/api/v1/policy-as-code/sync", post(no_git))
        .route("/api/v1/policy-as-code/repo", get(no_git))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BundleFilter {
    name: Option<String>,
    bundle_name: Option<String>,
}

async fn list_bundles(
    State(state): State<AppState>,
    Query(filter): Query<BundleFilter>,
    Query(page): Query<Page>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match policy_as_code::list_bundles(pool, filter.name.as_deref(), page.limit(50), page.offset())
        .await
    {
        Ok((items, total)) => Json(json!({ "items": items, "total": total })).into_response(),
        Err(e) => internal_error(e),
    }
}

async fn get_bundle(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match policy_as_code::get_bundle(pool, &id).await {
        Ok(Some(bundle)) => Json(bundle).into_response(),
        Ok(None) => not_found("Bundle"),
        Err(e) => internal_error(e),
    }
}

async fn delete_bundle(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match policy_as_code::delete_bundle(pool, &id).await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => not_found("Bundle"),
        Err(e) => internal_error(e),
    }
}

async fn list_deployments(
    State(state): State<AppState>,
    Query(filter): Query<BundleFilter>,
    Query(page): Query<Page>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match policy_as_code::list_deployments(pool, filter.bundle_name.as_deref(), page.limit(50))
        .await
    {
        Ok(deployments) => Json(json!({ "deployments": deployments })).into_response(),
        Err(e) => internal_error(e),
    }
}

async fn no_git() -> Response {
    not_implemented("sy-core cannot read policy bundles from a git repository yet")
}

async fn no_opa() -> Response {
    not_implemented(
        "Deploying and evaluating policies needs an OPA client, which sy-core does not have yet",
    )
}
