//! Custom dashboard routes (TS `dashboard-routes.ts`).

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde_json::json;

use crate::db::dashboards::{self, DashboardFields};
use crate::routes::Page;
use crate::routes::respond::{bad_request, db_unavailable, internal_error, not_found};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/dashboards",
            get(list_dashboards).post(create_dashboard),
        )
        .route(
            "/api/v1/dashboards/{id}",
            get(get_dashboard)
                .put(update_dashboard)
                .delete(delete_dashboard),
        )
}

/// The shared `CustomDashboardSchema`'s limits.
fn check(fields: &DashboardFields) -> Result<(), &'static str> {
    let length = |text: &Option<String>| text.as_deref().map(|t| t.chars().count());
    if length(&fields.name).is_some_and(|n| !(1..=200).contains(&n)) {
        return Err("name must be 1 to 200 characters long");
    }
    if length(&fields.description).is_some_and(|n| n > 1000) {
        return Err("description must be at most 1000 characters long");
    }
    Ok(())
}

/// GET /api/v1/dashboards — newest first; `{ dashboards, total }`.
async fn list_dashboards(State(state): State<AppState>, Query(page): Query<Page>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match dashboards::list_dashboards(pool, page.limit(50), page.offset()).await {
        Ok((dashboards, total)) => {
            Json(json!({ "dashboards": dashboards, "total": total })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

async fn create_dashboard(
    State(state): State<AppState>,
    Json(fields): Json<DashboardFields>,
) -> Response {
    if fields.name.is_none() {
        return bad_request("name is required");
    }
    if let Err(problem) = check(&fields) {
        return bad_request(problem);
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match dashboards::create_dashboard(pool, &fields).await {
        Ok(dashboard) => {
            (StatusCode::CREATED, Json(json!({ "dashboard": dashboard }))).into_response()
        }
        Err(e) => internal_error(e),
    }
}

async fn get_dashboard(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match dashboards::get_dashboard(pool, &id).await {
        Ok(Some(dashboard)) => Json(json!({ "dashboard": dashboard })).into_response(),
        Ok(None) => not_found("Dashboard"),
        Err(e) => internal_error(e),
    }
}

async fn update_dashboard(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(fields): Json<DashboardFields>,
) -> Response {
    if let Err(problem) = check(&fields) {
        return bad_request(problem);
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match dashboards::update_dashboard(pool, &id, &fields).await {
        Ok(Some(dashboard)) => Json(json!({ "dashboard": dashboard })).into_response(),
        Ok(None) => not_found("Dashboard"),
        Err(e) => internal_error(e),
    }
}

async fn delete_dashboard(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match dashboards::delete_dashboard(pool, &id).await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => not_found("Dashboard"),
        Err(e) => internal_error(e),
    }
}
