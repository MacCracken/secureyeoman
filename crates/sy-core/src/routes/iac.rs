//! IaC routes — infrastructure-as-code templates and the record of what was
//! deployed from them (TS `iac-routes.ts`). sy-core deploys nothing itself.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use serde::Deserialize;

use crate::auth::middleware::AuthContext;
use crate::db::iac::{self, DeploymentReport, TemplateFilter};
use crate::routes::respond::{
    bad_request, db_unavailable, internal_error, not_found, not_implemented,
};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/iac/templates", get(list_templates))
        .route(
            "/api/v1/iac/templates/{templateId}",
            get(get_template).delete(delete_template),
        )
        .route("/api/v1/iac/sync", post(no_repository))
        .route("/api/v1/iac/repo", get(no_repository))
        .route("/api/v1/iac/validate", post(validate_template))
        .route(
            "/api/v1/iac/sra/{controlId}/templates",
            get(list_sra_templates),
        )
        .route(
            "/api/v1/iac/deployments",
            get(list_deployments).post(record_deployment),
        )
        .route(
            "/api/v1/iac/deployments/{deploymentId}",
            get(get_deployment),
        )
}

const DEPLOYMENT_STATUSES: &[&str] = &[
    "pending",
    "planning",
    "applying",
    "applied",
    "failed",
    "destroyed",
    "rolled_back",
];

/// The TS lists held 50 rows unless asked for up to 200.
fn page_limit(limit: Option<i64>) -> i64 {
    limit.filter(|l| *l >= 1).unwrap_or(50).min(200)
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TemplateQuery {
    tool: Option<String>,
    cloud_provider: Option<String>,
    category: Option<String>,
    sra_control_id: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

/// `{ items, total }`, newest first and without the templates' files.
async fn templates(state: &AppState, q: &TemplateQuery) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let filter = TemplateFilter {
        tool: q.tool.as_deref(),
        cloud_provider: q.cloud_provider.as_deref(),
        category: q.category.as_deref(),
        sra_control_id: q.sra_control_id.as_deref(),
    };
    let offset = q.offset.unwrap_or(0).max(0);
    match iac::list_templates(pool, &filter, page_limit(q.limit), offset).await {
        Ok((items, total)) => {
            Json(serde_json::json!({ "items": items, "total": total })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

async fn list_templates(State(state): State<AppState>, Query(q): Query<TemplateQuery>) -> Response {
    templates(&state, &q).await
}

/// GET /api/v1/iac/sra/{controlId}/templates — what remediates a control.
async fn list_sra_templates(
    State(state): State<AppState>,
    Path(control_id): Path<String>,
) -> Response {
    let q = TemplateQuery {
        sra_control_id: Some(control_id),
        ..Default::default()
    };
    templates(&state, &q).await
}

async fn get_template(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match iac::get_template(pool, &id).await {
        Ok(Some(template)) => Json(template).into_response(),
        Ok(None) => not_found("Template"),
        Err(e) => internal_error(e),
    }
}

async fn delete_template(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match iac::delete_template(pool, &id).await {
        Ok(true) => Json(serde_json::json!({ "ok": true })).into_response(),
        Ok(false) => not_found("Template"),
        Err(e) => internal_error(e),
    }
}

async fn no_repository() -> Response {
    not_implemented("sy-core cannot read templates from a git repository yet")
}

async fn validate_template() -> Response {
    not_implemented("sy-core has no template validator yet")
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeploymentQuery {
    template_name: Option<String>,
    limit: Option<i64>,
}

/// GET /api/v1/iac/deployments — newest first; `{ deployments }`.
async fn list_deployments(
    State(state): State<AppState>,
    Query(q): Query<DeploymentQuery>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match iac::list_deployments(pool, q.template_name.as_deref(), page_limit(q.limit)).await {
        Ok(rows) => Json(serde_json::json!({ "deployments": rows })).into_response(),
        Err(e) => internal_error(e),
    }
}

async fn get_deployment(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match iac::get_deployment(pool, &id).await {
        Ok(Some(deployment)) => Json(deployment).into_response(),
        Ok(None) => not_found("Deployment"),
        Err(e) => internal_error(e),
    }
}

/// POST /api/v1/iac/deployments — record what a pipeline deployed, with the
/// status it had; 201 `{ deployment }`.
async fn record_deployment(
    State(state): State<AppState>,
    auth: Option<Extension<AuthContext>>,
    Json(report): Json<DeploymentReport>,
) -> Response {
    if report.template_id.is_empty() || report.template_name.is_empty() || report.status.is_empty()
    {
        return bad_request("templateId, templateName, and status are required");
    }
    if !DEPLOYMENT_STATUSES.contains(&report.status.as_str()) {
        return bad_request(format!(
            "status must be one of: {}",
            DEPLOYMENT_STATUSES.join(", ")
        ));
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let caller = auth.map(|Extension(auth)| auth.user_id);
    let deployed_by = report
        .deployed_by
        .as_deref()
        .or(caller.as_deref())
        .unwrap_or("api");
    match iac::record_deployment(pool, &report, deployed_by).await {
        Ok(row) => (
            StatusCode::CREATED,
            Json(serde_json::json!({ "deployment": row })),
        )
            .into_response(),
        Err(e) => internal_error(e),
    }
}
