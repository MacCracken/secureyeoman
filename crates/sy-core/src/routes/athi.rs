//! ATHI threat scenario routes (actors, techniques, harms, impacts), at the
//! TS gateway's paths and in its shapes.

use axum::extract::{Extension, Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::auth::middleware::AuthContext;
use crate::db::athi::{self, ScenarioFields, ScenarioFilter};
use crate::routes::Page;
use crate::routes::respond::{bad_request, db_unavailable, internal_error, not_found};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/security/athi/scenarios",
            get(list_scenarios).post(create_scenario),
        )
        .route(
            "/api/v1/security/athi/scenarios/{id}",
            get(get_scenario)
                .put(update_scenario)
                .delete(delete_scenario),
        )
        .route(
            "/api/v1/security/athi/scenarios/{id}/link-events",
            post(link_events),
        )
        .route(
            "/api/v1/security/athi/scenarios/by-technique/{technique}",
            get(scenarios_by_technique),
        )
        .route("/api/v1/security/athi/matrix", get(risk_matrix))
        .route("/api/v1/security/athi/top-risks", get(top_risks))
        .route("/api/v1/security/athi/summary", get(summary))
}

const ACTORS: &[&str] = &[
    "nation_state",
    "cybercriminal",
    "insider",
    "hacktivist",
    "competitor",
    "automated_agent",
];
const TECHNIQUES: &[&str] = &[
    "prompt_injection",
    "data_poisoning",
    "model_theft",
    "supply_chain",
    "social_engineering",
    "adversarial_input",
    "privilege_escalation",
];
const HARMS: &[&str] = &[
    "data_breach",
    "misinformation",
    "service_disruption",
    "privacy_violation",
    "financial_loss",
    "reputational_damage",
    "safety_risk",
];
const IMPACTS: &[&str] = &[
    "regulatory_penalty",
    "operational_downtime",
    "customer_trust_loss",
    "ip_theft",
    "legal_liability",
];
const STATUSES: &[&str] = &[
    "identified",
    "assessed",
    "mitigated",
    "accepted",
    "monitoring",
];
const MITIGATION_STATUSES: &[&str] = &["planned", "in_progress", "implemented", "verified"];

/// Create and update bodies: everything up to `severity` but `description` is
/// required to create.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScenarioRequest {
    title: Option<String>,
    description: Option<String>,
    actor: Option<String>,
    techniques: Option<Vec<String>>,
    harms: Option<Vec<String>>,
    impacts: Option<Vec<String>>,
    likelihood: Option<i16>,
    severity: Option<i16>,
    mitigations: Option<Vec<Mitigation>>,
    linked_event_ids: Option<Vec<String>>,
    status: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct Mitigation {
    description: String,
    #[serde(default = "planned")]
    status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    owner: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    effectiveness: Option<f64>,
}

fn planned() -> String {
    "planned".into()
}

fn one_of(field: &str, value: &str, allowed: &[&str]) -> Result<(), String> {
    if allowed.contains(&value) {
        Ok(())
    } else {
        Err(format!("{field} must be one of: {}", allowed.join(", ")))
    }
}

impl ScenarioRequest {
    fn missing(&self) -> Option<&'static str> {
        [
            ("title", self.title.is_none()),
            ("actor", self.actor.is_none()),
            ("techniques", self.techniques.is_none()),
            ("harms", self.harms.is_none()),
            ("impacts", self.impacts.is_none()),
            ("likelihood", self.likelihood.is_none()),
            ("severity", self.severity.is_none()),
        ]
        .into_iter()
        .find_map(|(field, missing)| missing.then_some(field))
    }

    fn into_fields(self) -> Result<ScenarioFields, String> {
        if let Some(title) = &self.title
            && (title.trim().is_empty() || title.chars().count() > 300)
        {
            return Err("title must be 1-300 characters".into());
        }
        if let Some(actor) = &self.actor {
            one_of("actor", actor, ACTORS)?;
        }
        if let Some(status) = &self.status {
            one_of("status", status, STATUSES)?;
        }
        for (field, values, allowed) in [
            ("techniques", &self.techniques, TECHNIQUES),
            ("harms", &self.harms, HARMS),
            ("impacts", &self.impacts, IMPACTS),
        ] {
            let Some(values) = values else { continue };
            if values.is_empty() {
                return Err(format!("{field} must name at least one"));
            }
            for value in values {
                one_of(field, value, allowed)?;
            }
        }
        for (field, value) in [("likelihood", self.likelihood), ("severity", self.severity)] {
            if value.is_some_and(|v| !(1..=5).contains(&v)) {
                return Err(format!("{field} must be between 1 and 5"));
            }
        }
        for m in self.mitigations.iter().flatten() {
            one_of("mitigation status", &m.status, MITIGATION_STATUSES)?;
            if m.effectiveness.is_some_and(|e| !(0.0..=100.0).contains(&e)) {
                return Err("effectiveness must be between 0 and 100".into());
            }
        }
        Ok(ScenarioFields {
            title: self.title,
            description: self.description,
            actor: self.actor,
            techniques: self.techniques.map(|v| json!(v)),
            harms: self.harms.map(|v| json!(v)),
            impacts: self.impacts.map(|v| json!(v)),
            likelihood: self.likelihood,
            severity: self.severity,
            mitigations: self.mitigations.map(|v| json!(v)),
            linked_event_ids: self.linked_event_ids,
            status: self.status,
        })
    }
}

/// GET .../scenarios — `{ items, total }`, highest risk first; `?actor=`,
/// `status` and `orgId` filter.
async fn list_scenarios(
    State(state): State<AppState>,
    Query(filter): Query<ScenarioFilter>,
    Query(page): Query<Page>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match athi::list_scenarios(pool, &filter, page.limit(20), page.offset()).await {
        Ok((items, total)) => Json(json!({ "items": items, "total": total })).into_response(),
        Err(e) => internal_error(e),
    }
}

/// POST .../scenarios — `201 { scenario }`.
async fn create_scenario(
    State(state): State<AppState>,
    auth: Option<Extension<AuthContext>>,
    Json(body): Json<ScenarioRequest>,
) -> Response {
    if let Some(field) = body.missing() {
        return bad_request(format!("{field} is required"));
    }
    let fields = match body.into_fields() {
        Ok(fields) => fields,
        Err(message) => return bad_request(message),
    };
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let created_by = auth.as_ref().map(|Extension(a)| a.user_id.as_str());
    match athi::create_scenario(pool, &fields, created_by).await {
        Ok(row) => (StatusCode::CREATED, Json(json!({ "scenario": row }))).into_response(),
        Err(e) => internal_error(e),
    }
}

/// GET .../scenarios/{id} — `{ scenario }`.
async fn get_scenario(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match athi::get_scenario(pool, &id).await {
        Ok(Some(row)) => Json(json!({ "scenario": row })).into_response(),
        Ok(None) => not_found("Scenario"),
        Err(e) => internal_error(e),
    }
}

/// PUT .../scenarios/{id} — partial update; `{ scenario }`.
async fn update_scenario(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<ScenarioRequest>,
) -> Response {
    let fields = match body.into_fields() {
        Ok(fields) => fields,
        Err(message) => return bad_request(message),
    };
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match athi::update_scenario(pool, &id, &fields).await {
        Ok(Some(row)) => Json(json!({ "scenario": row })).into_response(),
        Ok(None) => not_found("Scenario"),
        Err(e) => internal_error(e),
    }
}

/// DELETE .../scenarios/{id} — 204, or 404.
async fn delete_scenario(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match athi::delete_scenario(pool, &id).await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => not_found("Scenario"),
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LinkEventsRequest {
    #[serde(default)]
    event_ids: Vec<String>,
}

/// POST .../scenarios/{id}/link-events — `{ scenario }`.
async fn link_events(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<LinkEventsRequest>,
) -> Response {
    if body.event_ids.is_empty() {
        return bad_request("eventIds must be a non-empty array of strings");
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match athi::link_events(pool, &id, &body.event_ids).await {
        Ok(Some(row)) => Json(json!({ "scenario": row })).into_response(),
        Ok(None) => not_found("Scenario"),
        Err(e) => internal_error(e),
    }
}

/// GET .../scenarios/by-technique/{technique} — `{ scenarios }`.
async fn scenarios_by_technique(
    State(state): State<AppState>,
    Path(technique): Path<String>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match athi::scenarios_by_technique(pool, &technique).await {
        Ok(rows) => Json(json!({ "scenarios": rows })).into_response(),
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OrgQuery {
    org_id: Option<String>,
}

/// GET .../matrix — `{ matrix }`: a cell per actor and technique.
async fn risk_matrix(State(state): State<AppState>, Query(q): Query<OrgQuery>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match athi::risk_matrix(pool, q.org_id.as_deref()).await {
        Ok(matrix) => Json(json!({ "matrix": matrix })).into_response(),
        Err(e) => internal_error(e),
    }
}

/// GET .../top-risks — `{ topRisks }`, `?limit=` (10, at most 50).
async fn top_risks(
    State(state): State<AppState>,
    Query(q): Query<OrgQuery>,
    Query(page): Query<Page>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let filter = ScenarioFilter {
        org_id: q.org_id,
        ..Default::default()
    };
    match athi::list_scenarios(pool, &filter, page.limit(10).min(50), 0).await {
        Ok((rows, _)) => Json(json!({ "topRisks": rows })).into_response(),
        Err(e) => internal_error(e),
    }
}

/// GET .../summary — `{ summary }`.
async fn summary(State(state): State<AppState>, Query(q): Query<OrgQuery>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match athi::summary(pool, q.org_id.as_deref()).await {
        Ok(summary) => Json(json!({ "summary": summary })).into_response(),
        Err(e) => internal_error(e),
    }
}
