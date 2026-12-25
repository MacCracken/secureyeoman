//! AI provider accounts — the stored accounts and what they cost.
//!
//! An account's key lived in the TS gateway's encrypted secrets store. sy-core
//! has none and reads provider keys from its environment, so whatever needs an
//! account's key (adding, checking, rotating) answers 501.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Deserializer};

use crate::db::provider_accounts;
use crate::routes::respond::{
    bad_request, db_unavailable, internal_error, not_found, not_implemented,
};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/provider-accounts",
            get(list_accounts).post(needs_the_key),
        )
        .route("/api/v1/provider-accounts/costs", get(account_costs))
        .route(
            "/api/v1/provider-accounts/validate-all",
            post(needs_the_key),
        )
        .route(
            "/api/v1/provider-accounts/{id}",
            get(get_account).put(update_account).delete(delete_account),
        )
        .route(
            "/api/v1/provider-accounts/{id}/set-default",
            post(set_default),
        )
        .route(
            "/api/v1/provider-accounts/{id}/validate",
            post(needs_the_key),
        )
        .route("/api/v1/provider-accounts/{id}/rotate", post(needs_the_key))
}

/// The states the table's check constraint allows.
const STATUSES: [&str; 4] = ["active", "invalid", "rate_limited", "disabled"];

async fn needs_the_key() -> Response {
    not_implemented(
        "sy-core has no store for the keys of provider accounts; it uses the provider keys in its environment",
    )
}

#[derive(Deserialize)]
struct ListQuery {
    provider: Option<String>,
}

/// GET /provider-accounts — the accounts, as a bare array.
async fn list_accounts(State(state): State<AppState>, Query(q): Query<ListQuery>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match provider_accounts::list_accounts(pool, q.provider.as_deref()).await {
        Ok(rows) => Json(rows).into_response(),
        Err(e) => internal_error(e),
    }
}

async fn get_account(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    account(provider_accounts::get_account(pool, &id).await)
}

fn account(found: Result<Option<provider_accounts::ProviderAccountRow>, sqlx::Error>) -> Response {
    match found {
        Ok(Some(row)) => Json(row).into_response(),
        Ok(None) => not_found("Provider account"),
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateAccount {
    label: Option<String>,
    /// `null` clears it; absent leaves it.
    #[serde(default, deserialize_with = "present")]
    base_url: Option<Option<String>>,
    status: Option<String>,
}

fn present<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Option<String>>, D::Error> {
    Option::deserialize(d).map(Some)
}

async fn update_account(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<UpdateAccount>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    if body
        .status
        .as_deref()
        .is_some_and(|s| !STATUSES.contains(&s))
    {
        return bad_request("status must be active, invalid, rate_limited or disabled");
    }
    account(
        provider_accounts::update_account(
            pool,
            &id,
            body.label.as_deref(),
            body.base_url.as_ref().map(|url| url.as_deref()),
            body.status.as_deref(),
        )
        .await,
    )
}

async fn delete_account(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match provider_accounts::delete_account(pool, &id).await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => not_found("Provider account"),
        Err(e) => internal_error(e),
    }
}

async fn set_default(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    account(provider_accounts::set_default(pool, &id).await)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CostQuery {
    /// Unix milliseconds.
    from: Option<i64>,
    to: Option<i64>,
    account_id: Option<String>,
}

/// GET /provider-accounts/costs — the recorded cost of each account.
async fn account_costs(State(state): State<AppState>, Query(q): Query<CostQuery>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match provider_accounts::cost_summary(pool, q.from, q.to, q.account_id.as_deref()).await {
        Ok(rows) => Json(rows).into_response(),
        Err(e) => internal_error(e),
    }
}
