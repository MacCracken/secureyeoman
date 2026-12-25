//! Capture consent routes — asking a user to have their screen or camera
//! captured, and their answer (TS `capture-consent-routes.ts`).

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use serde::Deserialize;

use crate::auth::middleware::AuthContext;
use crate::db::capture::{self, CaptureConsentRow, Scope};
use crate::routes::audit_action;
use crate::routes::respond::{bad_request, db_unavailable, error, internal_error, not_found};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/capture/consent/request", post(request_consent))
        .route("/api/v1/capture/consent/pending", get(list_pending))
        .route("/api/v1/capture/consent/{id}", get(get_consent))
        .route("/api/v1/capture/consent/{id}/grant", post(grant_consent))
        .route("/api/v1/capture/consent/{id}/deny", post(deny_consent))
        .route("/api/v1/capture/consent/{id}/revoke", post(revoke_consent))
}

const RESOURCES: &[&str] = &[
    "capture.screen",
    "capture.camera",
    "capture.clipboard",
    "capture.keystrokes",
];

/// How long a request stays open: by default, and at most.
const DEFAULT_TIMEOUT_MS: u32 = 30_000;
const MAX_TIMEOUT_MS: u32 = 300_000;
/// Seconds of capture to ask for when the request does not say.
const DEFAULT_DURATION: u32 = 60;

fn audit(state: &AppState, auth: AuthContext, event: &str, consent: &CaptureConsentRow, why: &str) {
    audit_action(
        state,
        Some(Extension(auth)),
        event,
        why,
        serde_json::json!({
            "consentId": consent.id,
            "userId": consent.user_id,
            "requestedBy": consent.requested_by,
            "scope": consent.scope,
            "status": consent.status,
        }),
    );
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConsentRequest {
    #[serde(default)]
    scope: Scope,
    /// Whom to ask; the caller when absent.
    user_id: Option<String>,
    timeout_ms: Option<u32>,
}

/// POST /api/v1/capture/consent/request — 201 with the pending consent.
async fn request_consent(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
    Json(mut body): Json<ConsentRequest>,
) -> Response {
    if body.scope.resource.is_empty() || body.scope.purpose.trim().is_empty() {
        return bad_request("scope.resource and scope.purpose are required");
    }
    if !RESOURCES.contains(&body.scope.resource.as_str()) {
        return bad_request(format!(
            "scope.resource must be one of: {}",
            RESOURCES.join(", ")
        ));
    }
    if body.scope.duration == 0 {
        body.scope.duration = DEFAULT_DURATION;
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let user_id = body.user_id.as_deref().unwrap_or(&auth.user_id);
    let timeout = body
        .timeout_ms
        .unwrap_or(DEFAULT_TIMEOUT_MS)
        .min(MAX_TIMEOUT_MS);
    match capture::request(pool, user_id, &auth.user_id, &body.scope, timeout).await {
        Ok(consent) => {
            audit(
                &state,
                auth,
                "consent:requested",
                &consent,
                "Consent requested",
            );
            (StatusCode::CREATED, Json(consent)).into_response()
        }
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/capture/consent/pending — what the caller has yet to answer;
/// `{ consents }`.
async fn list_pending(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match capture::list_pending(pool, &auth.user_id).await {
        Ok(consents) => Json(serde_json::json!({ "consents": consents })).into_response(),
        Err(e) => internal_error(e),
    }
}

/// The consent `id` names, or the refusal to answer with. An id that is no
/// UUID names none.
async fn stored(pool: &sqlx::PgPool, id: &str) -> Result<CaptureConsentRow, Response> {
    let Ok(id) = id.parse() else {
        return Err(not_found("Consent"));
    };
    capture::get(pool, id)
        .await
        .map_err(internal_error)?
        .ok_or_else(|| not_found("Consent"))
}

async fn get_consent(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match stored(pool, &id).await {
        Ok(consent) => Json(consent).into_response(),
        Err(refusal) => refusal,
    }
}

/// POST /api/v1/capture/consent/{id}/grant. Consent is the user's own to give:
/// whoever asked for it cannot grant it in their place.
async fn grant_consent(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
    Path(id): Path<String>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let asked = match stored(pool, &id).await {
        Ok(consent) => consent,
        Err(refusal) => return refusal,
    };
    if asked.user_id != auth.user_id {
        return error(
            StatusCode::FORBIDDEN,
            "Only the user who is asked can grant this",
        );
    }
    match capture::grant(pool, asked.id).await {
        Ok(Some(consent)) => {
            audit(&state, auth, "consent:granted", &consent, "Consent granted");
            Json(consent).into_response()
        }
        Ok(None) => bad_request(format!("Consent is {}, not pending", asked.status)),
        Err(e) => internal_error(e),
    }
}

#[derive(Default, Deserialize)]
struct Denial {
    reason: Option<String>,
}

/// POST /api/v1/capture/consent/{id}/deny — the reason goes to the audit log.
async fn deny_consent(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
    Path(id): Path<String>,
    body: Option<Json<Denial>>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let asked = match stored(pool, &id).await {
        Ok(consent) => consent,
        Err(refusal) => return refusal,
    };
    match capture::change_status(pool, asked.id, "pending", "denied").await {
        Ok(Some(consent)) => {
            let reason = body.and_then(|Json(denial)| denial.reason);
            let why = format!(
                "Consent denied: {}",
                reason.as_deref().unwrap_or("User denied")
            );
            audit(&state, auth, "consent:denied", &consent, &why);
            Json(consent).into_response()
        }
        Ok(None) => bad_request(format!("Consent is {}, not pending", asked.status)),
        Err(e) => internal_error(e),
    }
}

async fn revoke_consent(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
    Path(id): Path<String>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let asked = match stored(pool, &id).await {
        Ok(consent) => consent,
        Err(refusal) => return refusal,
    };
    match capture::change_status(pool, asked.id, "granted", "revoked").await {
        Ok(Some(consent)) => {
            audit(&state, auth, "consent:revoked", &consent, "Consent revoked");
            Json(consent).into_response()
        }
        Ok(None) => bad_request(format!(
            "Cannot revoke consent with status {}",
            asked.status
        )),
        Err(e) => internal_error(e),
    }
}
