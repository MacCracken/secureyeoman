//! Access review routes — campaigns in which reviewers go through who has
//! access to what (TS `access-review-routes.ts`).

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use serde::Deserialize;
use serde_json::json;

use crate::auth::middleware::AuthContext;
use crate::db::access_review::{self, CampaignRow, NewCampaign};
use crate::routes::audit_action;
use crate::routes::respond::{bad_request, db_unavailable, error, internal_error, not_found};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/security/access-review/entitlements",
            get(entitlement_report),
        )
        .route(
            "/api/v1/security/access-review/campaigns",
            get(list_campaigns).post(create_campaign),
        )
        .route(
            "/api/v1/security/access-review/campaigns/{id}",
            get(get_campaign),
        )
        .route(
            "/api/v1/security/access-review/campaigns/{id}/decisions",
            post(submit_decision),
        )
        .route(
            "/api/v1/security/access-review/campaigns/{id}/close",
            post(close_campaign),
        )
}

const STATUSES: &[&str] = &["open", "in_review", "closed", "expired"];
const DECISIONS: &[&str] = &["approve", "revoke", "flag"];
const DAY_MS: i64 = 24 * 60 * 60 * 1000;

/// GET /api/v1/security/access-review/entitlements — `{ entitlements, total }`.
async fn entitlement_report(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match access_review::entitlement_report(pool).await {
        Ok(entitlements) => {
            let total = entitlements.len();
            Json(json!({ "entitlements": entitlements, "total": total })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
struct CampaignQuery {
    status: Option<String>,
}

/// GET /api/v1/security/access-review/campaigns — `{ campaigns, total }`.
async fn list_campaigns(State(state): State<AppState>, Query(q): Query<CampaignQuery>) -> Response {
    let status = q.status.as_deref().filter(|s| !s.is_empty());
    if status.is_some_and(|s| !STATUSES.contains(&s)) {
        return bad_request(format!(
            "Invalid status. Must be one of: {}",
            STATUSES.join(", ")
        ));
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match access_review::list_campaigns(pool, status).await {
        Ok(campaigns) => {
            let total = campaigns.len();
            Json(json!({ "campaigns": campaigns, "total": total })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct CampaignRequest {
    name: String,
    reviewer_ids: Vec<String>,
    scope: Option<String>,
    expiry_days: i64,
}

impl Default for CampaignRequest {
    fn default() -> Self {
        Self {
            name: String::new(),
            reviewer_ids: Vec::new(),
            scope: None,
            expiry_days: 30,
        }
    }
}

/// POST /api/v1/security/access-review/campaigns — 201 `{ campaign }`.
async fn create_campaign(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
    Json(body): Json<CampaignRequest>,
) -> Response {
    if body.name.trim().is_empty() {
        return bad_request("name is required");
    }
    if body.reviewer_ids.is_empty() {
        return bad_request("reviewerIds must be a non-empty array");
    }
    if !(1..=365).contains(&body.expiry_days) {
        return bad_request("expiryDays must be between 1 and 365");
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let new = NewCampaign {
        name: &body.name,
        reviewer_ids: &body.reviewer_ids,
        scope: body.scope.as_deref(),
        created_by: &auth.user_id,
        expires_at: chrono::Utc::now().timestamp_millis() + body.expiry_days * DAY_MS,
    };
    match access_review::create_campaign(pool, &new).await {
        Ok((campaign, entitlements)) => {
            audit_action(
                &state,
                Some(Extension(auth)),
                "access_review.campaign_created",
                "Access review campaign created",
                json!({
                    "campaignId": campaign.id,
                    "reviewerIds": campaign.reviewer_ids,
                    "scope": campaign.scope,
                    "entitlementCount": entitlements,
                }),
            );
            (StatusCode::CREATED, Json(json!({ "campaign": campaign }))).into_response()
        }
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/security/access-review/campaigns/{id} — `{ campaign }`, with
/// its `entitlements` and `decisions`.
async fn get_campaign(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let read = async {
        let Some(campaign) = access_review::get_campaign(pool, &id).await? else {
            return Ok(None);
        };
        let mut campaign = json!(campaign);
        campaign["entitlements"] = json!(access_review::list_entitlements(pool, &id).await?);
        campaign["decisions"] = json!(access_review::list_decisions(pool, &id).await?);
        Ok(Some(campaign))
    };
    match read.await {
        Ok(Some(campaign)) => Json(json!({ "campaign": campaign })).into_response(),
        Ok(None) => not_found("Campaign"),
        Err(e) => internal_error(e),
    }
}

/// 409 for a campaign that is over.
fn is_over(campaign: &CampaignRow) -> Response {
    error(
        StatusCode::CONFLICT,
        format!("The campaign is {}", campaign.status),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DecisionRequest {
    entitlement_id: String,
    decision: String,
    justification: Option<String>,
}

/// POST /api/v1/security/access-review/campaigns/{id}/decisions — the caller's
/// decision, who has to be one of the campaign's reviewers; 201 `{ decision }`.
async fn submit_decision(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
    Path(id): Path<String>,
    Json(body): Json<DecisionRequest>,
) -> Response {
    if !DECISIONS.contains(&body.decision.as_str()) {
        return bad_request(format!(
            "Invalid decision. Must be one of: {}",
            DECISIONS.join(", ")
        ));
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let campaign = match access_review::get_campaign(pool, &id).await {
        Ok(Some(campaign)) => campaign,
        Ok(None) => return not_found("Campaign"),
        Err(e) => return internal_error(e),
    };
    if !campaign.is_open() {
        return is_over(&campaign);
    }
    if !campaign.reviewer_ids.contains(&auth.user_id) {
        return error(
            StatusCode::CONFLICT,
            "You are not an assigned reviewer of this campaign",
        );
    }
    let recorded = access_review::record_decision(
        pool,
        &id,
        &body.entitlement_id,
        &auth.user_id,
        &body.decision,
        body.justification.as_deref(),
    );
    match recorded.await {
        Ok(Some(decision)) => {
            (StatusCode::CREATED, Json(json!({ "decision": decision }))).into_response()
        }
        Ok(None) => not_found("Entitlement"),
        Err(e) => internal_error(e),
    }
}

/// POST /api/v1/security/access-review/campaigns/{id}/close — carries out the
/// revocations; `{ campaign }`.
async fn close_campaign(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
    Path(id): Path<String>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match access_review::close_campaign(pool, &id).await {
        Ok(Some(closed)) => {
            audit_action(
                &state,
                Some(Extension(auth)),
                "access_review.campaign_closed",
                "Access review campaign closed",
                json!({
                    "campaignId": id,
                    "revocationsApplied": closed.revoked,
                    "revocationsFailed": closed.to_revoke - closed.revoked as i64,
                }),
            );
            Json(json!({ "campaign": closed.campaign })).into_response()
        }
        Ok(None) => match access_review::get_campaign(pool, &id).await {
            Ok(Some(campaign)) => is_over(&campaign),
            Ok(None) => not_found("Campaign"),
            Err(e) => internal_error(e),
        },
        Err(e) => internal_error(e),
    }
}
