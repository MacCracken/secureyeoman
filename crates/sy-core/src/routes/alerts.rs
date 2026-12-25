//! Alert routes — alert rules (TS `alert-routes.ts`). Nothing in sy-core
//! samples metrics against the rules or notifies their channels, so stored
//! rules can be read, changed, switched off and deleted, while creating,
//! switching on and testing one answer 501: a rule that never fires is worse
//! than none.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};

use crate::db::alerts::{self, AlertRulePatch};
use crate::routes::Page;
use crate::routes::respond::{db_unavailable, error, internal_error, not_implemented};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/alerts/rules", get(list_rules).post(create_rule))
        .route(
            "/api/v1/alerts/rules/{id}",
            get(get_rule).patch(update_rule).delete(delete_rule),
        )
        .route("/api/v1/alerts/rules/{id}/test", post(test_rule))
}

const OPERATORS: &[&str] = &["gt", "lt", "gte", "lte", "eq"];

fn not_found() -> Response {
    error(StatusCode::NOT_FOUND, "Alert rule not found")
}

/// GET /api/v1/alerts/rules — oldest first; `{ rules, total }`.
async fn list_rules(State(state): State<AppState>, Query(page): Query<Page>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match alerts::list_rules(pool, page.limit(50), page.offset()).await {
        Ok((rules, total)) => {
            Json(serde_json::json!({ "rules": rules, "total": total })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/alerts/rules/{id} — `{ rule }`.
async fn get_rule(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match alerts::get_rule(pool, &id).await {
        Ok(Some(rule)) => Json(serde_json::json!({ "rule": rule })).into_response(),
        Ok(None) => not_found(),
        Err(e) => internal_error(e),
    }
}

async fn create_rule() -> Response {
    not_implemented("Alert rules cannot be created: this server does not evaluate them yet")
}

fn validate(patch: &AlertRulePatch) -> Result<(), String> {
    for (field, value) in [("name", &patch.name), ("metricPath", &patch.metric_path)] {
        if value.as_deref().is_some_and(|v| v.trim().is_empty()) {
            return Err(format!("{field} must not be empty"));
        }
    }
    if let Some(op) = patch.operator.as_deref()
        && !OPERATORS.contains(&op)
    {
        return Err(format!("operator must be one of: {}", OPERATORS.join(", ")));
    }
    // Beyond what the `real` column holds, a number reads as infinite.
    if patch.threshold.is_some_and(|t| !t.is_finite()) {
        return Err("threshold is out of range".to_string());
    }
    if patch.cooldown_seconds.is_some_and(|s| s < 0) {
        return Err("cooldownSeconds must not be negative".to_string());
    }
    Ok(())
}

/// PATCH /api/v1/alerts/rules/{id} — `{ rule }`; 501 for switching a disabled
/// rule on.
async fn update_rule(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(patch): Json<AlertRulePatch>,
) -> Response {
    if let Err(message) = validate(&patch) {
        return error(StatusCode::BAD_REQUEST, &message);
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    if patch.enabled == Some(true) {
        match alerts::get_rule(pool, &id).await {
            Ok(Some(rule)) if !rule.enabled => {
                return not_implemented(
                    "Alert rules cannot be enabled: this server does not evaluate them yet",
                );
            }
            Ok(_) => {}
            Err(e) => return internal_error(e),
        }
    }
    match alerts::update_rule(pool, &id, &patch).await {
        Ok(Some(rule)) => Json(serde_json::json!({ "rule": rule })).into_response(),
        Ok(None) => not_found(),
        Err(e) => internal_error(e),
    }
}

async fn delete_rule(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match alerts::delete_rule(pool, &id).await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => not_found(),
        Err(e) => internal_error(e),
    }
}

/// POST /api/v1/alerts/rules/{id}/test — 501: there is no metric to test
/// against, and "would not fire" would be invented.
async fn test_rule() -> Response {
    not_implemented("Alert rules cannot be tested: this server does not sample metrics for them")
}
