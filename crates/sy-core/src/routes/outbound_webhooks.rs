//! Outbound webhook routes — the subscriptions (TS `integration-routes.ts`)
//! and the CI/CD webhook timeline.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;

use crate::db::outbound_webhooks::{self, EVENTS, WebhookFields};
use crate::routes::respond::{
    bad_request, db_unavailable, internal_error, not_found, not_implemented,
};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/outbound-webhooks",
            get(list_webhooks).post(create_webhook),
        )
        .route(
            "/api/v1/outbound-webhooks/{id}",
            get(get_webhook).put(update_webhook).delete(delete_webhook),
        )
        .route("/api/v1/outbound-webhooks/{id}/test", post(test_webhook))
        .route("/api/v1/webhooks/timeline", get(webhook_timeline))
}

const WHAT: &str = "Outbound webhook";

/// What is wrong with the fields that were sent, if anything.
fn invalid(webhook: &WebhookFields) -> Option<String> {
    if webhook
        .name
        .as_ref()
        .is_some_and(|name| name.trim().is_empty())
    {
        return Some("name cannot be empty".into());
    }
    if webhook
        .url
        .as_ref()
        .is_some_and(|url| !crate::net::is_public_http_url(url))
    {
        return Some(
            "url must be an http(s) URL that does not point to a private or loopback address"
                .into(),
        );
    }
    let unknown = webhook
        .events
        .iter()
        .flatten()
        .find(|event| !EVENTS.contains(&event.as_str()));
    unknown.map(|event| format!("Unknown event {event:?}; one of: {}", EVENTS.join(", ")))
}

#[derive(Deserialize)]
struct WebhookQuery {
    enabled: Option<String>,
}

/// GET /api/v1/outbound-webhooks — oldest first; `{ webhooks, total }`.
async fn list_webhooks(State(state): State<AppState>, Query(q): Query<WebhookQuery>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match outbound_webhooks::list_webhooks(pool, q.enabled.map(|e| e == "true")).await {
        Ok(rows) => {
            Json(serde_json::json!({ "total": rows.len(), "webhooks": rows })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

/// POST /api/v1/outbound-webhooks — 201 `{ webhook }`.
async fn create_webhook(
    State(state): State<AppState>,
    Json(body): Json<WebhookFields>,
) -> Response {
    if body.name.is_none() || body.url.is_none() {
        return bad_request("name and url are required");
    }
    if let Some(why) = invalid(&body) {
        return bad_request(why);
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match outbound_webhooks::create_webhook(pool, &body).await {
        Ok(row) => (
            StatusCode::CREATED,
            Json(serde_json::json!({ "webhook": row })),
        )
            .into_response(),
        Err(e) => internal_error(e),
    }
}

async fn get_webhook(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match outbound_webhooks::get_webhook(pool, &id).await {
        Ok(Some(row)) => Json(serde_json::json!({ "webhook": row })).into_response(),
        Ok(None) => not_found(WHAT),
        Err(e) => internal_error(e),
    }
}

/// PUT /api/v1/outbound-webhooks/{id} — partial update; `{ webhook }`.
async fn update_webhook(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<WebhookFields>,
) -> Response {
    if let Some(why) = invalid(&body) {
        return bad_request(why);
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match outbound_webhooks::update_webhook(pool, &id, &body).await {
        Ok(Some(row)) => Json(serde_json::json!({ "webhook": row })).into_response(),
        Ok(None) => not_found(WHAT),
        Err(e) => internal_error(e),
    }
}

async fn delete_webhook(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match outbound_webhooks::delete_webhook(pool, &id).await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => not_found(WHAT),
        Err(e) => internal_error(e),
    }
}

async fn test_webhook() -> Response {
    not_implemented("This server does not deliver outbound webhooks yet")
}

/// GET /api/v1/webhooks/timeline — the CI/CD webhooks received since the
/// start: none, as nothing here accepts them.
async fn webhook_timeline() -> Response {
    Json(serde_json::json!({ "events": [], "total": 0 })).into_response()
}
