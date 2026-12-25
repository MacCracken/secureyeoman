//! Intent routes — organizational intent documents at the TS gateway's paths
//! and in its shapes. Documents are stored and served; nothing in this server
//! evaluates agent actions against them, so the enforcement log holds only
//! what a TS gateway recorded.

use std::time::Duration;

use axum::extract::{Extension, Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Value, json};

use crate::auth::middleware::AuthContext;
use crate::db::audit::NewAuditEntry;
use crate::db::intent::{self, EnforcementLogFilter, IntentMeta};
use crate::routes::Page;
use crate::routes::respond::{
    bad_request, db_unavailable, error, internal_error, not_found, not_implemented,
};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/intent", get(list_intents).post(create_intent))
        .route("/api/v1/intent/active", get(active_intent))
        .route("/api/v1/intent/enforcement-log", get(enforcement_log))
        .route("/api/v1/intent/signals/{id}/value", get(read_signal))
        .route(
            "/api/v1/intent/{id}",
            get(get_intent).put(update_intent).delete(delete_intent),
        )
        .route("/api/v1/intent/{id}/activate", post(activate_intent))
        .route(
            "/api/v1/intent/{id}/goals/{goalId}/timeline",
            get(goal_timeline),
        )
}

// ── The document (TS `OrgIntentDocSchema`) ───────────────────────────────

/// A string that must not be empty (zod `min(1)`).
fn filled<'de, D: Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
    let value = String::deserialize(deserializer)?;
    if value.is_empty() {
        return Err(serde::de::Error::custom("a required text is empty"));
    }
    Ok(value)
}

/// A number between 0 and 1.
fn ratio<'de, D: Deserializer<'de>>(deserializer: D) -> Result<f64, D::Error> {
    let value = f64::deserialize(deserializer)?;
    if !(0.0..=1.0).contains(&value) {
        return Err(serde::de::Error::custom("expected a number from 0 to 1"));
    }
    Ok(value)
}

/// A goal's priority, 1 to 100.
fn priority<'de, D: Deserializer<'de>>(deserializer: D) -> Result<u8, D::Error> {
    let value = u8::deserialize(deserializer)?;
    if !(1..=100).contains(&value) {
        return Err(serde::de::Error::custom("priority must be 1 to 100"));
    }
    Ok(value)
}

fn v1() -> String {
    "v1".into()
}

fn admin() -> String {
    "admin".into()
}

fn fifty() -> u8 {
    50
}

fn half() -> f64 {
    0.5
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct IntentDoc {
    #[serde(default = "v1")]
    api_version: String,
    #[serde(deserialize_with = "filled")]
    name: String,
    #[serde(default)]
    goals: Vec<Goal>,
    #[serde(default)]
    signals: Vec<Signal>,
    #[serde(default)]
    data_sources: Vec<DataSource>,
    #[serde(default)]
    authorized_actions: Vec<AuthorizedAction>,
    #[serde(default)]
    tradeoff_profiles: Vec<TradeoffProfile>,
    #[serde(default)]
    hard_boundaries: Vec<HardBoundary>,
    #[serde(default)]
    policies: Vec<Policy>,
    #[serde(default)]
    delegation_framework: DelegationFramework,
    #[serde(default)]
    context: Vec<ContextEntry>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Goal {
    #[serde(deserialize_with = "filled")]
    id: String,
    #[serde(deserialize_with = "filled")]
    name: String,
    #[serde(default)]
    description: String,
    #[serde(default = "fifty", deserialize_with = "priority")]
    priority: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    active_when: Option<String>,
    #[serde(default)]
    success_criteria: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    completion_condition: Option<String>,
    #[serde(default = "admin")]
    owner_role: String,
    #[serde(default)]
    skills: Vec<String>,
    #[serde(default)]
    signals: Vec<String>,
    #[serde(default)]
    authorized_actions: Vec<String>,
}

/// Which side of its threshold a signal is a problem on.
#[derive(Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Direction {
    #[default]
    Above,
    Below,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Signal {
    #[serde(deserialize_with = "filled")]
    id: String,
    #[serde(deserialize_with = "filled")]
    name: String,
    #[serde(default)]
    description: String,
    /// Ids of `dataSources`; the first one gives the value.
    #[serde(default)]
    data_sources: Vec<String>,
    #[serde(default)]
    direction: Direction,
    threshold: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    warning_threshold: Option<f64>,
}

#[derive(PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum DataSourceType {
    Http,
    McpTool,
    Postgres,
    Prometheus,
    Custom,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DataSource {
    #[serde(deserialize_with = "filled")]
    id: String,
    #[serde(deserialize_with = "filled")]
    name: String,
    r#type: DataSourceType,
    #[serde(deserialize_with = "filled")]
    connection: String,
    /// The name of an environment variable, not a secret.
    #[serde(skip_serializing_if = "Option::is_none")]
    auth_secret: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    schema: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AuthorizedAction {
    #[serde(deserialize_with = "filled")]
    id: String,
    #[serde(deserialize_with = "filled")]
    description: String,
    #[serde(default)]
    applies_to_goals: Vec<String>,
    #[serde(default)]
    applies_to_signals: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    required_role: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    conditions: Option<String>,
    #[serde(default)]
    mcp_tools: Vec<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TradeoffProfile {
    #[serde(deserialize_with = "filled")]
    id: String,
    #[serde(deserialize_with = "filled")]
    name: String,
    #[serde(default = "half", deserialize_with = "ratio")]
    speed_vs_thoroughness: f64,
    #[serde(default = "half", deserialize_with = "ratio")]
    cost_vs_quality: f64,
    #[serde(default = "half", deserialize_with = "ratio")]
    autonomy_vs_confirmation: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    notes: Option<String>,
    #[serde(default)]
    is_default: bool,
}

#[derive(Serialize, Deserialize)]
struct HardBoundary {
    #[serde(deserialize_with = "filled")]
    id: String,
    #[serde(deserialize_with = "filled")]
    rule: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    rego: Option<String>,
    #[serde(default)]
    rationale: String,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Enforcement {
    Warn,
    #[default]
    Block,
}

#[derive(Serialize, Deserialize)]
struct Policy {
    #[serde(flatten)]
    boundary: HardBoundary,
    #[serde(default)]
    enforcement: Enforcement,
}

#[derive(Default, Serialize, Deserialize)]
struct DelegationFramework {
    #[serde(default)]
    tenants: Vec<DelegationTenant>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DelegationTenant {
    #[serde(deserialize_with = "filled")]
    id: String,
    #[serde(deserialize_with = "filled")]
    principle: String,
    #[serde(default)]
    decision_boundaries: Vec<String>,
}

#[derive(Serialize, Deserialize)]
struct ContextEntry {
    #[serde(deserialize_with = "filled")]
    key: String,
    value: String,
}

/// Check a document and fill in its defaults.
fn parse_doc(body: Value) -> Result<(IntentDoc, Value), String> {
    let doc: IntentDoc =
        serde_json::from_value(body).map_err(|e| format!("Invalid intent document: {e}"))?;
    let stored = serde_json::to_value(&doc).map_err(|e| e.to_string())?;
    Ok((doc, stored))
}

// ── Documents ────────────────────────────────────────────────────────────

/// GET /api/v1/intent — `{ intents }`: metadata, newest first.
async fn list_intents(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match intent::list_intents(pool).await {
        Ok(intents) => Json(json!({ "intents": intents })).into_response(),
        Err(e) => internal_error(e),
    }
}

/// Record who created or activated a document.
fn audit(
    state: &AppState,
    auth: &Option<Extension<AuthContext>>,
    event: &str,
    action: &str,
    doc: &IntentMeta,
) {
    let mut entry =
        NewAuditEntry::new(event, "info", &format!("Intent doc {action}: {}", doc.name))
            .metadata(json!({ "intentId": doc.id, "name": doc.name }));
    if let Some(Extension(auth)) = auth {
        entry = entry.user(&auth.user_id);
    }
    state.audit_event(entry);
}

/// POST /api/v1/intent — `201 { intent }`, not active yet.
async fn create_intent(
    State(state): State<AppState>,
    auth: Option<Extension<AuthContext>>,
    Json(body): Json<Value>,
) -> Response {
    let (doc, stored) = match parse_doc(body) {
        Ok(parsed) => parsed,
        Err(message) => return bad_request(message),
    };
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match intent::create_intent(pool, &doc.name, &doc.api_version, &stored).await {
        Ok(row) => {
            audit(&state, &auth, "intent_doc_created", "created", &row.meta);
            (
                StatusCode::CREATED,
                Json(json!({ "intent": row.to_json() })),
            )
                .into_response()
        }
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/intent/active — `{ intent }`, or 404 when none is active.
async fn active_intent(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match intent::active_intent(pool).await {
        Ok(Some(row)) => Json(json!({ "intent": row.to_json() })).into_response(),
        Ok(None) => error(StatusCode::NOT_FOUND, "No active intent document"),
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/intent/{id} — `{ intent }`.
async fn get_intent(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match intent::get_intent(pool, &id).await {
        Ok(Some(row)) => Json(json!({ "intent": row.to_json() })).into_response(),
        Ok(None) => not_found("Intent document"),
        Err(e) => internal_error(e),
    }
}

/// PUT /api/v1/intent/{id} — replaces the sections given and keeps the rest;
/// `{ intent }`.
async fn update_intent(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(patch): Json<serde_json::Map<String, Value>>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let mut merged = match intent::get_intent(pool, &id).await {
        Ok(Some(row)) => match row.doc {
            Value::Object(doc) => doc,
            _ => Default::default(),
        },
        Ok(None) => return not_found("Intent document"),
        Err(e) => return internal_error(e),
    };
    merged.extend(patch);
    let (doc, stored) = match parse_doc(Value::Object(merged)) {
        Ok(parsed) => parsed,
        Err(message) => return bad_request(message),
    };
    match intent::update_intent(pool, &id, &doc.name, &doc.api_version, &stored).await {
        Ok(Some(row)) => Json(json!({ "intent": row.to_json() })).into_response(),
        Ok(None) => not_found("Intent document"),
        Err(e) => internal_error(e),
    }
}

/// DELETE /api/v1/intent/{id} — 204, or 404.
async fn delete_intent(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match intent::delete_intent(pool, &id).await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => not_found("Intent document"),
        Err(e) => internal_error(e),
    }
}

/// POST /api/v1/intent/{id}/activate — make it the one active document;
/// `{ success: true }`.
async fn activate_intent(
    State(state): State<AppState>,
    auth: Option<Extension<AuthContext>>,
    Path(id): Path<String>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match intent::activate_intent(pool, &id).await {
        Ok(Some(row)) => {
            audit(
                &state,
                &auth,
                "intent_doc_activated",
                "activated",
                &row.meta,
            );
            Json(json!({ "success": true })).into_response()
        }
        Ok(None) => not_found("Intent document"),
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/intent/enforcement-log — `{ entries }`, newest first;
/// `?eventType=`, `agentId`, `itemId` and `since` (Unix ms) filter.
async fn enforcement_log(
    State(state): State<AppState>,
    Query(filter): Query<EnforcementLogFilter>,
    Query(page): Query<Page>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match intent::enforcement_log(pool, &filter, page.limit(100)).await {
        Ok(entries) => Json(json!({ "entries": entries })).into_response(),
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/intent/{id}/goals/{goalId}/timeline — `{ entries }`, oldest
/// first.
async fn goal_timeline(
    State(state): State<AppState>,
    Path((id, goal)): Path<(String, String)>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match intent::get_intent(pool, &id).await {
        Ok(Some(_)) => {}
        Ok(None) => return not_found("Intent document"),
        Err(e) => return internal_error(e),
    }
    match intent::goal_timeline(pool, &id, &goal).await {
        Ok(entries) => Json(json!({ "entries": entries })).into_response(),
        Err(e) => internal_error(e),
    }
}

// ── Signals ──────────────────────────────────────────────────────────────

/// Bound on reading a signal from its HTTP data source.
const SIGNAL_TIMEOUT: Duration = Duration::from_secs(10);

/// The number an HTTP data source answers: a bare JSON number or `{ value }`.
async fn fetch_signal(url: &str) -> Option<f64> {
    let response = crate::net::client()
        .get(url)
        .timeout(SIGNAL_TIMEOUT)
        .send()
        .await
        .ok()?
        .error_for_status()
        .ok()?;
    let body: Value = response.json().await.ok()?;
    body.as_f64().or_else(|| body.get("value")?.as_f64())
}

/// A signal's reading in the TS `SignalReadResult` shape.
fn signal_reading(signal: &Signal, value: f64) -> Value {
    let past = |limit: f64| match signal.direction {
        Direction::Above => value > limit,
        Direction::Below => value < limit,
    };
    let (name, threshold) = (&signal.name, signal.threshold);
    let (status, message) = if past(threshold) {
        let side = match signal.direction {
            Direction::Above => "above",
            Direction::Below => "below",
        };
        (
            "critical",
            format!("{name} is {side} threshold ({value} vs {threshold})"),
        )
    } else if let Some(warning) = signal.warning_threshold.filter(|w| past(*w)) {
        (
            "warning",
            format!("{name} is approaching threshold ({value} vs {warning})"),
        )
    } else {
        ("healthy", format!("{name} is healthy ({value})"))
    };
    json!({
        "signalId": signal.id,
        "value": value,
        "threshold": threshold,
        "direction": signal.direction,
        "status": status,
        "message": message,
    })
}

/// GET /api/v1/intent/signals/{id}/value — a signal of the active document,
/// read now. A value that cannot be read is an error: TS reported such a
/// signal as "healthy".
async fn read_signal(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let doc = match intent::active_intent(pool).await {
        Ok(Some(row)) => row.doc,
        Ok(None) => return error(StatusCode::NOT_FOUND, "No active intent document"),
        Err(e) => return internal_error(e),
    };
    let doc = match parse_doc(doc) {
        Ok((doc, _)) => doc,
        Err(message) => return error(StatusCode::INTERNAL_SERVER_ERROR, message),
    };
    let Some(signal) = doc.signals.iter().find(|s| s.id == id) else {
        return error(
            StatusCode::NOT_FOUND,
            format!("Signal '{id}' not found in active intent"),
        );
    };
    let source = signal
        .data_sources
        .first()
        .and_then(|source| doc.data_sources.iter().find(|d| d.id == *source));
    match source {
        None => error(
            StatusCode::NOT_FOUND,
            format!("Signal '{id}' has no data source"),
        ),
        Some(source) if source.r#type == DataSourceType::Http => {
            match fetch_signal(&source.connection).await {
                Some(value) => Json(signal_reading(signal, value)).into_response(),
                None => error(
                    StatusCode::BAD_GATEWAY,
                    format!("{} value unavailable", signal.name),
                ),
            }
        }
        Some(_) => not_implemented("Only signals with an http data source can be read here"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn documents_get_the_ts_defaults_and_checks() {
        let (_, doc) = parse_doc(json!({
            "name": "Acme",
            "goals": [{ "id": "g1", "name": "Uptime" }],
            "policies": [{ "id": "p1", "rule": "no deletes", "unknown": 1 }],
        }))
        .unwrap();
        assert_eq!(doc["apiVersion"], "v1");
        assert_eq!(doc["goals"][0]["priority"], 50);
        assert_eq!(doc["goals"][0]["ownerRole"], "admin");
        assert_eq!(
            doc["policies"][0],
            json!({ "id": "p1", "rule": "no deletes", "rationale": "", "enforcement": "block" })
        );
        assert_eq!(doc["delegationFramework"], json!({ "tenants": [] }));

        for bad in [
            json!({}),
            json!({ "name": "" }),
            json!({ "name": "x", "goals": [{ "id": "g", "name": "n", "priority": 101 }] }),
            json!({ "name": "x", "tradeoffProfiles": [{ "id": "t", "name": "n", "costVsQuality": 2 }] }),
            json!({ "name": "x", "signals": [{ "id": "s", "name": "n" }] }),
            json!({ "name": "x", "dataSources": [{ "id": "d", "name": "n", "type": "ftp", "connection": "c" }] }),
        ] {
            assert!(parse_doc(bad.clone()).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_signal_is_judged_by_its_direction() {
        let mut signal = Signal {
            id: "s".into(),
            name: "Latency".into(),
            description: String::new(),
            data_sources: vec![],
            direction: Direction::Above,
            threshold: 100.0,
            warning_threshold: Some(80.0),
        };
        let status = |s: &Signal, v| signal_reading(s, v)["status"].clone();
        assert_eq!(status(&signal, 101.0), "critical");
        assert_eq!(status(&signal, 90.0), "warning");
        assert_eq!(status(&signal, 10.0), "healthy");
        signal.direction = Direction::Below;
        signal.warning_threshold = None;
        assert_eq!(status(&signal, 99.0), "critical");
        assert_eq!(status(&signal, 101.0), "healthy");
    }
}
