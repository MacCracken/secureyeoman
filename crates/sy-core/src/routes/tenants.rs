//! Tenant routes — the registry of tenants, for administrators (TS
//! `tenant-routes.ts`).

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Extension, Json, Router};
use serde::Deserialize;

use crate::auth::middleware::AuthContext;
use crate::db::audit::NewAuditEntry;
use crate::db::tenants;
use crate::routes::Page;
use crate::routes::respond::{bad_request, db_unavailable, internal_error, not_found};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/admin/tenants",
            get(list_tenants).post(create_tenant),
        )
        .route(
            "/api/v1/admin/tenants/{id}",
            get(get_tenant).put(update_tenant).delete(delete_tenant),
        )
}

/// The tenant that everything belongs to until there are others.
const DEFAULT_TENANT: &str = "default";
const DEFAULT_PLAN: &str = "free";
const MAX_SLUG_BYTES: usize = 63;

fn is_slug(slug: &str) -> bool {
    (1..=MAX_SLUG_BYTES).contains(&slug.len())
        && slug
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && !slug.starts_with('-')
        && !slug.ends_with('-')
}

/// GET /api/v1/admin/tenants — `{ tenants, total, limit, offset }`, oldest
/// first.
async fn list_tenants(State(state): State<AppState>, Query(page): Query<Page>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let (limit, offset) = (page.limit(50), page.offset());
    match tenants::list_tenants(pool, limit, offset).await {
        Ok((tenants, total)) => Json(serde_json::json!({
            "tenants": tenants,
            "total": total,
            "limit": limit,
            "offset": offset,
        }))
        .into_response(),
        Err(e) => internal_error(e),
    }
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct CreateTenantRequest {
    name: String,
    slug: String,
    plan: Option<String>,
}

/// POST /api/v1/admin/tenants — 201 `{ tenant }`.
async fn create_tenant(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
    Json(body): Json<CreateTenantRequest>,
) -> Response {
    let name = body.name.trim();
    if name.is_empty() || body.slug.is_empty() {
        return bad_request("name and slug are required");
    }
    if !is_slug(&body.slug) {
        return bad_request(
            "Invalid slug: must be lowercase alphanumeric and hyphens, no leading/trailing hyphens",
        );
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let plan = body.plan.as_deref().unwrap_or(DEFAULT_PLAN);
    match tenants::create_tenant(pool, name, &body.slug, plan).await {
        Ok(tenant) => {
            state.audit_event(
                NewAuditEntry::new(
                    "tenant_created",
                    "info",
                    &format!("Tenant created: {}", tenant.slug),
                )
                .user(&auth.user_id)
                .metadata(serde_json::json!({ "tenantId": tenant.id, "slug": tenant.slug })),
            );
            (
                StatusCode::CREATED,
                Json(serde_json::json!({ "tenant": tenant })),
            )
                .into_response()
        }
        Err(sqlx::Error::Database(db)) if db.is_unique_violation() => {
            bad_request(format!("Slug already exists: {}", body.slug))
        }
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/admin/tenants/{id} — `{ tenant }`.
async fn get_tenant(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match tenants::get_tenant(pool, &id).await {
        Ok(Some(tenant)) => Json(serde_json::json!({ "tenant": tenant })).into_response(),
        Ok(None) => not_found("Tenant"),
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
struct UpdateTenantRequest {
    name: Option<String>,
    plan: Option<String>,
    metadata: Option<serde_json::Map<String, serde_json::Value>>,
}

/// PUT /api/v1/admin/tenants/{id} — `{ tenant }`; what is left out stays.
async fn update_tenant(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<UpdateTenantRequest>,
) -> Response {
    let name = body.name.as_deref().map(str::trim);
    if name == Some("") {
        return bad_request("name must not be empty");
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match tenants::update_tenant(
        pool,
        &id,
        name,
        body.plan.as_deref(),
        body.metadata.as_ref(),
    )
    .await
    {
        Ok(Some(tenant)) => Json(serde_json::json!({ "tenant": tenant })).into_response(),
        Ok(None) => not_found("Tenant"),
        Err(e) => internal_error(e),
    }
}

/// DELETE /api/v1/admin/tenants/{id} — 204; never the default tenant.
async fn delete_tenant(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
    Path(id): Path<String>,
) -> Response {
    if id == DEFAULT_TENANT {
        return bad_request("Cannot delete the default tenant");
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match tenants::delete_tenant(pool, &id).await {
        Ok(true) => {
            state.audit_event(
                NewAuditEntry::new("tenant_deleted", "warn", &format!("Tenant deleted: {id}"))
                    .user(&auth.user_id)
                    .metadata(serde_json::json!({ "tenantId": id })),
            );
            StatusCode::NO_CONTENT.into_response()
        }
        Ok(false) => not_found("Tenant"),
        Err(e) => internal_error(e),
    }
}
