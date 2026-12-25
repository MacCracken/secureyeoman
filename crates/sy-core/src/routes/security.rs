//! Security routes — events, the security policy, TLS, constitutional AI, TEE,
//! the guardrail pipeline and key rotation.

use super::not_implemented;
use crate::db::security;
use crate::routes::respond::{db_unavailable, internal_error, not_found};
use crate::state::AppState;
use crate::types::config::env_value;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::{get, patch, post, put};
use axum::{Json, Router};
use serde::Deserialize;

pub fn router() -> Router<AppState> {
    Router::new()
        // ── Security events ──
        .route("/api/v1/security/events", get(list_security_events))
        .route("/api/v1/security/events/{id}", get(get_security_event))
        // ── Security policy ──
        .route("/api/v1/security/policy", get(get_security_policy))
        .route("/api/v1/security/policy", patch(patch_security_policy))
        // ── Constitutional AI ──
        .route(
            "/api/v1/security/constitutional/principles",
            get(list_principles),
        )
        .route(
            "/api/v1/security/constitutional/critique",
            post(critique_response),
        )
        .route(
            "/api/v1/security/constitutional/revise",
            post(revise_response),
        )
        // ── TEE ──
        .route("/api/v1/security/tee/providers", get(list_tee_providers))
        .route(
            "/api/v1/security/tee/attestation/{provider}",
            get(get_attestation_history),
        )
        .route(
            "/api/v1/security/tee/verify/{provider}",
            post(verify_attestation),
        )
        // ── Guardrail pipeline ──
        .route(
            "/api/v1/security/guardrail-pipeline/filters",
            get(list_guardrail_filters),
        )
        .route(
            "/api/v1/security/guardrail-pipeline/filters/{filterId}/toggle",
            put(toggle_guardrail_filter),
        )
        .route(
            "/api/v1/security/guardrail-pipeline/metrics",
            get(get_guardrail_metrics),
        )
        .route(
            "/api/v1/security/guardrail-pipeline/metrics/reset",
            post(reset_guardrail_metrics),
        )
        .route(
            "/api/v1/security/guardrail-pipeline/test",
            post(test_guardrail_pipeline),
        )
        // ── TLS ──
        .route("/api/v1/security/tls", get(get_tls_status))
        .route("/api/v1/security/tls/generate", post(generate_certificate))
        // ── Key rotation ──
        .route("/api/v1/admin/key-rotation", get(get_rotation_status))
        .route(
            "/api/v1/admin/key-rotation/{name}/rotate",
            post(rotate_secret),
        )
}

// ── Security events ───────────────────────────────────────────────────────────

/// The audit events that are security events (TS `SECURITY_EVENT_TYPES`,
/// the shared `SecurityEventType`): the feed is a view of the audit chain.
pub const SECURITY_EVENT_TYPES: &[&str] = &[
    "auth_success",
    "auth_failure",
    "rate_limit",
    "injection_attempt",
    "permission_denied",
    "anomaly",
    "sandbox_violation",
    "config_change",
    "secret_access",
    "ai_request",
    "ai_response",
    // Not in the TS list. Emergency access is the first thing to look for,
    "break_glass_activated",
    "break_glass_activation_failed",
    "break_glass_key_generated",
    "break_glass_session_revoked",
    // then who was given which rights,
    "role_created",
    "role_updated",
    "role_deleted",
    "role_assigned",
    "role_revoked",
    // what was stopped in a hurry,
    "autonomy_emergency_stop",
    // and who shortened the audit log, all the more if it did not verify.
    crate::db::audit::RETENTION_EVENT,
];

#[derive(Deserialize)]
struct SecurityEventsQuery {
    /// Comma-separated audit levels.
    severity: Option<String>,
    /// Comma-separated event types; anything but a security event is ignored.
    #[serde(rename = "type")]
    event_type: Option<String>,
    from: Option<i64>,
    to: Option<i64>,
    limit: Option<i64>,
    offset: Option<i64>,
}

/// GET /api/v1/security/events — security events from the audit chain,
/// newest first: `{ events, total, limit, offset }`.
async fn list_security_events(
    State(s): State<AppState>,
    Query(q): Query<SecurityEventsQuery>,
) -> impl IntoResponse {
    let Some(pool) = s.db() else {
        return db_unavailable();
    };
    let limit = q.limit.filter(|l| *l >= 1).unwrap_or(50).min(1000);
    let offset = q.offset.unwrap_or(0).max(0);
    let events: Vec<&str> = match q.event_type.as_deref() {
        Some(types) => types
            .split(',')
            .map(str::trim)
            .filter(|t| SECURITY_EVENT_TYPES.contains(t))
            .collect(),
        None => SECURITY_EVENT_TYPES.to_vec(),
    };
    // An empty event list means "no event filter" to the query: types that
    // are not security events match nothing here, not the whole audit log.
    if events.is_empty() {
        return Json(serde_json::json!({
            "events": [], "total": 0, "limit": limit, "offset": offset,
        }))
        .into_response();
    }
    let filter = crate::db::audit::EntryFilter {
        from: q.from,
        to: q.to,
        levels: q
            .severity
            .as_deref()
            .map(|s| {
                s.split(',')
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default(),
        events,
        user_id: None,
        task_id: None,
    };
    match crate::db::audit::list_entries(pool, &filter, limit, offset).await {
        Ok((rows, total)) => Json(serde_json::json!({
            "events": rows.iter().map(crate::db::audit::AuditEntryRow::to_wire).collect::<Vec<_>>(),
            "total": total,
            "limit": limit,
            "offset": offset,
        }))
        .into_response(),
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/security/events/{id} — one security event; other audit
/// entries are not reachable through this route.
async fn get_security_event(
    State(s): State<AppState>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let Some(pool) = s.db() else {
        return db_unavailable();
    };
    match crate::db::audit::get_entry(pool, &id).await {
        Ok(Some(row)) if SECURITY_EVENT_TYPES.contains(&row.event.as_str()) => {
            Json(row.to_wire()).into_response()
        }
        Ok(_) => not_found("Security event"),
        Err(e) => internal_error(e),
    }
}

// ── Security policy ───────────────────────────────────────────────────────────

/// The stored policy (`security.policy`, key `security_policy`), or the
/// defaults when none is stored or the stored JSON is not an object.
pub(crate) async fn load_security_policy(
    pool: &sqlx::PgPool,
) -> Result<serde_json::Value, sqlx::Error> {
    let row: Option<(String,)> =
        sqlx::query_as("SELECT value FROM security.policy WHERE key = 'security_policy'")
            .fetch_optional(pool)
            .await?;
    Ok(row
        .and_then(|(json,)| serde_json::from_str::<serde_json::Value>(&json).ok())
        .filter(serde_json::Value::is_object)
        .unwrap_or_else(default_security_policy))
}

async fn get_security_policy(State(s): State<AppState>) -> impl IntoResponse {
    let Some(pool) = s.db() else {
        return db_unavailable();
    };
    match load_security_policy(pool).await {
        Ok(policy) => Json(reported_policy(policy)).into_response(),
        Err(e) => internal_error(e),
    }
}

/// Whether the stored security policy turns `flag` on (see
/// [`security::policy_allows`]).
pub(crate) async fn policy_allows(pool: &sqlx::PgPool, flag: &str) -> bool {
    security::policy_allows(pool, flag).await
}

fn default_security_policy() -> serde_json::Value {
    serde_json::json!({
        "allowSubAgents": false,
        "allowA2A": false,
        "allowSwarms": false,
        "allowExtensions": false,
        "allowExecution": false,
        "allowProactive": false,
        "allowWorkflows": false,
        "allowCommunityGitFetch": false,
        "allowExperiments": false,
        "allowStorybook": false,
        "allowMultimodal": false,
        "allowDesktopControl": false,
        "allowCamera": false,
        "allowDynamicTools": false,
        "sandboxDynamicTools": false,
        "allowAnomalyDetection": false,
        "allowSimulation": false,
        "sandboxFirecracker": false,
        "sandboxGvisor": false,
        "sandboxWasm": false,
        "sandboxCredentialProxy": false,
        "allowNetworkTools": false,
        "allowNetBoxWrite": false,
        "allowTwingate": false,
        "allowOrgIntent": false,
        "allowIntent": false,
        "allowIntentEditor": false,
        "allowKnowledgeBase": false,
        "allowCodeEditor": false,
        "allowAdvancedEditor": false,
    })
}

/// What a policy field holds.
#[derive(Clone, Copy)]
enum PolicyField {
    Bool,
    Number,
    Text,
    TextList,
    OneOf(&'static [&'static str]),
}

impl PolicyField {
    fn accepts(self, value: &serde_json::Value) -> bool {
        use serde_json::Value;
        match (self, value) {
            (Self::Bool, Value::Bool(_)) | (Self::Number, Value::Number(_)) => true,
            (Self::Text, Value::String(_)) => true,
            (Self::TextList, Value::Array(items)) => items.iter().all(Value::is_string),
            (Self::OneOf(allowed), Value::String(s)) => allowed.contains(&s.as_str()),
            _ => false,
        }
    }
}

const GUARD_MODES: &[&str] = &["block", "warn", "disabled"];
const GUARD_ACTIONS: &[&str] = &["block", "warn", "audit_only"];

/// The fields PATCH may set: the dashboard's `SecurityPolicy`, plus the TS
/// gateway's `communityGitUrl`. Other keys are ignored, as TS ignored them.
const POLICY_FIELDS: &[(&str, PolicyField)] = {
    use PolicyField::*;
    &[
        ("allowSubAgents", Bool),
        ("allowA2A", Bool),
        ("allowSwarms", Bool),
        ("allowExtensions", Bool),
        ("allowExecution", Bool),
        ("allowProactive", Bool),
        ("allowWorkflows", Bool),
        ("allowCommunityGitFetch", Bool),
        ("communityGitUrl", Text),
        ("allowExperiments", Bool),
        ("allowStorybook", Bool),
        ("allowMultimodal", Bool),
        ("allowDesktopControl", Bool),
        ("allowCamera", Bool),
        ("allowDynamicTools", Bool),
        ("sandboxDynamicTools", Bool),
        ("allowAnomalyDetection", Bool),
        ("allowSimulation", Bool),
        ("sandboxFirecracker", Bool),
        ("sandboxGvisor", Bool),
        ("sandboxWasm", Bool),
        ("sandboxCredentialProxy", Bool),
        ("allowNetworkTools", Bool),
        ("allowNetBoxWrite", Bool),
        ("allowTwingate", Bool),
        ("allowOrgIntent", Bool),
        ("allowIntent", Bool),
        ("allowIntentEditor", Bool),
        ("allowKnowledgeBase", Bool),
        ("allowCodeEditor", Bool),
        ("allowAdvancedEditor", Bool),
        ("allowTrainingExport", Bool),
        ("promptGuardMode", OneOf(GUARD_MODES)),
        ("responseGuardMode", OneOf(GUARD_MODES)),
        ("jailbreakThreshold", Number),
        ("jailbreakAction", OneOf(GUARD_ACTIONS)),
        ("strictSystemPromptConfidentiality", Bool),
        ("abuseDetectionEnabled", Bool),
        ("contentGuardrailsEnabled", Bool),
        (
            "contentGuardrailsPiiMode",
            OneOf(&["disabled", "detect_only", "redact"]),
        ),
        ("contentGuardrailsToxicityEnabled", Bool),
        ("contentGuardrailsToxicityMode", OneOf(GUARD_ACTIONS)),
        ("contentGuardrailsToxicityClassifierUrl", Text),
        ("contentGuardrailsToxicityThreshold", Number),
        ("contentGuardrailsBlockList", TextList),
        ("contentGuardrailsBlockedTopics", TextList),
        ("contentGuardrailsGroundingEnabled", Bool),
        ("contentGuardrailsGroundingMode", OneOf(&["flag", "block"])),
    ]
};

/// Fields for protections this server does not have. PATCH refuses them, and
/// GET reports them as off whatever is stored: a switch that shows "on" and
/// does nothing is worse than none. Whoever implements one takes it out here.
const NOT_ENFORCED: &[&str] = &[
    "sandboxDynamicTools",
    "allowAnomalyDetection",
    "sandboxFirecracker",
    "sandboxGvisor",
    "sandboxWasm",
    "sandboxCredentialProxy",
    "promptGuardMode",
    "responseGuardMode",
    "jailbreakThreshold",
    "jailbreakAction",
    "strictSystemPromptConfidentiality",
    "abuseDetectionEnabled",
    "contentGuardrailsToxicityEnabled",
    "contentGuardrailsToxicityMode",
    "contentGuardrailsToxicityClassifierUrl",
    "contentGuardrailsToxicityThreshold",
    "contentGuardrailsBlockedTopics",
    "contentGuardrailsGroundingEnabled",
    "contentGuardrailsGroundingMode",
];

/// The policy as clients get it: what is not enforced is off, or `null` where
/// the field has no such value, and named in `notEnforced`. What is not set is
/// off as well, and says so: the dashboard takes some for on otherwise.
fn reported_policy(mut policy: serde_json::Value) -> serde_json::Value {
    for (name, field) in POLICY_FIELDS {
        let off = match field {
            PolicyField::Bool => false.into(),
            PolicyField::TextList => serde_json::json!([]),
            PolicyField::OneOf(values) if values.contains(&"disabled") => "disabled".into(),
            _ => serde_json::Value::Null,
        };
        if NOT_ENFORCED.contains(name) || (policy[*name].is_null() && !off.is_null()) {
            policy[*name] = off;
        }
    }
    policy["notEnforced"] = NOT_ENFORCED.into();
    policy
}

/// The policy fields a PATCH body sets, or why it is refused.
fn policy_changes(
    body: &serde_json::Value,
) -> Result<serde_json::Map<String, serde_json::Value>, axum::response::Response> {
    let invalid = |message: &str| {
        (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": message })),
        )
            .into_response()
    };
    let Some(body) = body.as_object() else {
        return Err(invalid("Body must be a JSON object"));
    };
    let mut changes = serde_json::Map::new();
    for (key, value) in body {
        let Some((_, field)) = POLICY_FIELDS.iter().find(|(name, _)| name == key) else {
            continue;
        };
        if value.is_null() {
            continue; // `undefined` in TS: not a change
        }
        if !field.accepts(value) {
            return Err(invalid(&format!("Invalid value for {key}")));
        }
        if NOT_ENFORCED.contains(&key.as_str()) {
            return Err(not_implemented(&format!("The security setting {key}")));
        }
        if key == "contentGuardrailsBlockList"
            && let Err(reason) = crate::llm::guardrail::check_block_list(value)
        {
            return Err(invalid(&format!("Invalid block list: {reason}")));
        }
        changes.insert(key.clone(), value.clone());
    }
    if changes.is_empty() {
        return Err(invalid("No valid fields provided"));
    }
    Ok(changes)
}

/// PATCH /api/v1/security/policy — set some policy fields (the dashboard's
/// toggles), recorded in the audit chain as a `config_change`.
async fn patch_security_policy(
    State(s): State<AppState>,
    auth: Option<axum::Extension<crate::auth::middleware::AuthContext>>,
    Json(body): Json<serde_json::Value>,
) -> impl IntoResponse {
    let Some(pool) = s.db() else {
        return db_unavailable();
    };
    let changes = match policy_changes(&body) {
        Ok(changes) => changes,
        Err(refusal) => return refusal,
    };

    // Read-modify-write in one transaction, the row locked, so concurrent
    // toggles do not undo each other; a failed read must not fall back to
    // the defaults, or every other toggle would be reset by this write.
    let result: Result<serde_json::Value, sqlx::Error> = async {
        let mut tx = pool.begin().await?;
        let row: Option<(String,)> = sqlx::query_as(
            "SELECT value FROM security.policy WHERE key = 'security_policy' FOR UPDATE",
        )
        .fetch_optional(&mut *tx)
        .await?;
        let mut policy = row
            .and_then(|(json,)| serde_json::from_str::<serde_json::Value>(&json).ok())
            .filter(serde_json::Value::is_object)
            .unwrap_or_else(default_security_policy);
        if let Some(obj) = policy.as_object_mut() {
            obj.extend(changes.clone());
        }
        let now = chrono::Utc::now().timestamp_millis();
        sqlx::query(
            "INSERT INTO security.policy (key, value, updated_at) VALUES ('security_policy', $1, $2)
             ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = $2",
        )
        .bind(policy.to_string())
        .bind(now)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(policy)
    }
    .await;

    match result {
        Ok(policy) => {
            let mut entry = crate::db::audit::NewAuditEntry::new(
                "config_change",
                "info",
                "Security policy updated via dashboard",
            )
            .metadata(serde_json::json!({
                "changes": changes.keys().collect::<Vec<_>>(),
            }));
            entry.user_id = auth.map(|axum::Extension(ctx)| ctx.user_id);
            s.audit_event(entry);
            Json(reported_policy(policy)).into_response()
        }
        Err(e) => internal_error(e),
    }
}

// ── Constitutional AI (placeholder) ──────────────────────────────────────────

async fn list_principles() -> impl IntoResponse {
    Json(serde_json::json!({
        "principles": [
            {"id": "harmlessness", "name": "Harmlessness", "description": "Avoid harmful content."},
            {"id": "honesty", "name": "Honesty", "description": "Do not deceive."},
            {"id": "helpfulness", "name": "Helpfulness", "description": "Be genuinely useful."},
        ]
    }))
    .into_response()
}

/// Not implemented: it reported "No violations detected" without evaluating
/// anything.
async fn critique_response() -> impl IntoResponse {
    not_implemented("Constitutional critique")
}

/// Not implemented: it returned the response unchanged as the revision.
async fn revise_response() -> impl IntoResponse {
    not_implemented("Constitutional revision")
}

// ── TEE (placeholder) ─────────────────────────────────────────────────────────

async fn list_tee_providers() -> impl IntoResponse {
    Json(serde_json::json!({
        "providers": [
            {"id": "sgx", "name": "Intel SGX", "available": false},
            {"id": "sev", "name": "AMD SEV", "available": false},
            {"id": "trustzone", "name": "ARM TrustZone", "available": false},
        ]
    }))
    .into_response()
}

async fn get_attestation_history(Path(provider): Path<String>) -> impl IntoResponse {
    Json(serde_json::json!({
        "provider": provider,
        "attestations": [],
    }))
    .into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VerifyAttestationRequest {
    quote: Option<String>,
}

async fn verify_attestation(
    Path(provider): Path<String>,
    Json(_body): Json<VerifyAttestationRequest>,
) -> impl IntoResponse {
    Json(serde_json::json!({
        "provider": provider,
        "verified": false,
        "message": "TEE attestation verification not yet implemented.",
    }))
    .into_response()
}

// ── Guardrail pipeline (not implemented) ─────────────────────────────────────
//
// There is no guardrail pipeline in this server. These reported PII,
// prompt-injection and toxicity filters as enabled, accepted toggles, and
// passed every test input — a dashboard showing protection that did not exist.

async fn list_guardrail_filters() -> impl IntoResponse {
    not_implemented("The guardrail pipeline")
}

async fn toggle_guardrail_filter(Path(_filter_id): Path<String>) -> impl IntoResponse {
    not_implemented("The guardrail pipeline")
}

async fn get_guardrail_metrics() -> impl IntoResponse {
    not_implemented("The guardrail pipeline")
}

async fn reset_guardrail_metrics() -> impl IntoResponse {
    not_implemented("The guardrail pipeline")
}

async fn test_guardrail_pipeline() -> impl IntoResponse {
    not_implemented("The guardrail pipeline")
}

// ── TLS status ────────────────────────────────────────────────────────────────

/// GET /api/v1/security/tls — the TS `TlsCertStatus`. sy-core serves plain
/// HTTP: TLS is on when a proxy in front of it says so, and the certificate is
/// the proxy's, whose expiry is not known here.
async fn get_tls_status() -> impl IntoResponse {
    let enabled = std::env::var("TLS_TERMINATED_BY_PROXY").is_ok_and(|v| v == "true");

    Json(serde_json::json!({
        "enabled": enabled,
        "autoGenerated": false,
        "certPath": env_value("TLS_CERT_PATH"),
        "keyPath": env_value("TLS_KEY_PATH"),
        "caPath": None::<String>,
        "expiresAt": None::<i64>,
        "daysUntilExpiry": None::<i64>,
        "expired": false,
        "expiryWarning": false,
    }))
}

/// POST /api/v1/security/tls/generate
async fn generate_certificate() -> impl IntoResponse {
    crate::routes::respond::not_implemented(
        "sy-core does not serve TLS itself: give the proxy in front of it a certificate",
    )
}

// ── Key rotation (not implemented) ────────────────────────────────────────────

async fn get_rotation_status() -> impl IntoResponse {
    not_implemented("Secret rotation")
}

async fn rotate_secret(Path(_name): Path<String>) -> impl IntoResponse {
    not_implemented("Secret rotation")
}
