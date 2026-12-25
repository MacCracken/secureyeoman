//! Security reference architecture routes — blueprints of controls, how far an
//! infrastructure has them in place, and the compliance controls they cover
//! (TS `sra-routes.ts`).

use std::collections::{BTreeMap, HashMap};

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use serde::Deserialize;
use serde_json::json;

use crate::auth::middleware::AuthContext;
use crate::db::sra::{
    self, AssessmentFields, BlueprintFields, BlueprintFilter, Control, ControlResult, Summary,
};
use crate::routes::Page;
use crate::routes::respond::{bad_request, db_unavailable, internal_error, not_found};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/security/sra/blueprints",
            get(list_blueprints).post(create_blueprint),
        )
        .route(
            "/api/v1/security/sra/blueprints/{id}",
            get(get_blueprint)
                .put(update_blueprint)
                .delete(delete_blueprint),
        )
        .route(
            "/api/v1/security/sra/assessments",
            get(list_assessments).post(create_assessment),
        )
        .route(
            "/api/v1/security/sra/assessments/{id}",
            get(get_assessment).put(update_assessment),
        )
        .route(
            "/api/v1/security/sra/assessments/{id}/generate",
            post(generate_summary),
        )
        .route(
            "/api/v1/security/sra/compliance-mappings",
            get(compliance_mappings),
        )
        .route("/api/v1/security/sra/summary", get(executive_summary))
}

const PROVIDERS: &[&str] = &[
    "aws",
    "azure",
    "gcp",
    "multi_cloud",
    "on_premises",
    "hybrid",
    "generic",
];
const FRAMEWORKS: &[&str] = &[
    "aws_sra",
    "cisa_tra",
    "mcra",
    "nist_csf",
    "cis_benchmarks",
    "custom",
];
const DOMAINS: &[&str] = &[
    "identity_access",
    "network_security",
    "data_protection",
    "compute_workload",
    "logging_monitoring",
    "incident_response",
    "governance_compliance",
    "supply_chain",
    "account_organization",
    "application_security",
];
const PRIORITIES: &[&str] = &["critical", "high", "medium", "low"];
const BLUEPRINT_STATUSES: &[&str] = &["draft", "active", "archived"];
const ASSESSMENT_STATUSES: &[&str] = &["in_progress", "completed", "archived"];
const CONTROL_STATUSES: &[&str] = &[
    "not_assessed",
    "not_implemented",
    "partially_implemented",
    "fully_implemented",
    "not_applicable",
];

/// Whether `value`, where there is one, is among `allowed`.
fn one_of(name: &str, value: Option<&str>, allowed: &[&str]) -> Result<(), String> {
    match value {
        Some(value) if !allowed.contains(&value) => {
            Err(format!("{name} must be one of: {}", allowed.join(", ")))
        }
        _ => Ok(()),
    }
}

fn check_name(name: Option<&str>) -> Result<(), String> {
    match name.map(|name| name.chars().count()) {
        Some(1..=300) | None => Ok(()),
        Some(_) => Err("name must be 1 to 300 characters long".into()),
    }
}

/// The limits of the shared `SraBlueprintCreateSchema`.
fn check_blueprint(fields: &BlueprintFields) -> Result<(), String> {
    check_name(fields.name.as_deref())?;
    one_of("provider", fields.provider.as_deref(), PROVIDERS)?;
    one_of("framework", fields.framework.as_deref(), FRAMEWORKS)?;
    one_of("status", fields.status.as_deref(), BLUEPRINT_STATUSES)?;
    for control in fields.controls.iter().flatten() {
        one_of("A control's domain", Some(&control.domain), DOMAINS)?;
        one_of("A control's priority", Some(&control.priority), PRIORITIES)?;
    }
    Ok(())
}

/// The limits of the shared `SraAssessmentCreateSchema`.
fn check_assessment(fields: &AssessmentFields) -> Result<(), String> {
    check_name(fields.name.as_deref())?;
    one_of("status", fields.status.as_deref(), ASSESSMENT_STATUSES)?;
    for result in fields.control_results.iter().flatten() {
        one_of("A result's status", Some(&result.status), CONTROL_STATUSES)?;
    }
    let score = fields
        .summary
        .as_ref()
        .map(|summary| summary.compliance_score);
    if score.is_some_and(|score| !(0.0..=100.0).contains(&score)) {
        return Err("summary.complianceScore must be between 0 and 100".into());
    }
    Ok(())
}

fn user_id(auth: &Option<Extension<AuthContext>>) -> Option<&str> {
    auth.as_ref().map(|Extension(ctx)| ctx.user_id.as_str())
}

// ── Blueprints ───────────────────────────────────────────────────────────────

/// GET /api/v1/security/sra/blueprints — `{ items, total }`.
async fn list_blueprints(
    State(state): State<AppState>,
    Query(filter): Query<BlueprintFilter>,
    Query(page): Query<Page>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match sra::list_blueprints(pool, &filter, page.limit(50), page.offset()).await {
        Ok((items, total)) => Json(json!({ "items": items, "total": total })).into_response(),
        Err(e) => internal_error(e),
    }
}

/// POST /api/v1/security/sra/blueprints — 201 `{ blueprint }`.
async fn create_blueprint(
    State(state): State<AppState>,
    auth: Option<Extension<AuthContext>>,
    Json(fields): Json<BlueprintFields>,
) -> Response {
    if fields.name.is_none() || fields.provider.is_none() || fields.framework.is_none() {
        return bad_request("name, provider and framework are required");
    }
    if let Err(problem) = check_blueprint(&fields) {
        return bad_request(problem);
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match sra::create_blueprint(pool, &fields, user_id(&auth)).await {
        Ok(blueprint) => {
            (StatusCode::CREATED, Json(json!({ "blueprint": blueprint }))).into_response()
        }
        Err(e) => internal_error(e),
    }
}

async fn get_blueprint(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match sra::get_blueprint(pool, &id).await {
        Ok(Some(blueprint)) => Json(json!({ "blueprint": blueprint })).into_response(),
        Ok(None) => not_found("Blueprint"),
        Err(e) => internal_error(e),
    }
}

async fn update_blueprint(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(fields): Json<BlueprintFields>,
) -> Response {
    if let Err(problem) = check_blueprint(&fields) {
        return bad_request(problem);
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match sra::update_blueprint(pool, &id, &fields).await {
        Ok(Some(blueprint)) => Json(json!({ "blueprint": blueprint })).into_response(),
        Ok(None) => not_found("Blueprint"),
        Err(e) => internal_error(e),
    }
}

async fn delete_blueprint(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match sra::delete_blueprint(pool, &id).await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => not_found("Blueprint"),
        Err(e) => internal_error(e),
    }
}

// ── Assessments ──────────────────────────────────────────────────────────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AssessmentFilter {
    blueprint_id: Option<String>,
    status: Option<String>,
}

/// GET /api/v1/security/sra/assessments — `{ items, total }`.
async fn list_assessments(
    State(state): State<AppState>,
    Query(filter): Query<AssessmentFilter>,
    Query(page): Query<Page>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let blueprint = filter.blueprint_id.as_deref();
    let status = filter.status.as_deref();
    match sra::list_assessments(pool, blueprint, status, page.limit(50), page.offset()).await {
        Ok((items, total)) => Json(json!({ "items": items, "total": total })).into_response(),
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NewAssessment {
    #[serde(default)]
    blueprint_id: String,
    #[serde(flatten)]
    fields: AssessmentFields,
}

/// POST /api/v1/security/sra/assessments — 201 `{ assessment }`.
async fn create_assessment(
    State(state): State<AppState>,
    auth: Option<Extension<AuthContext>>,
    Json(new): Json<NewAssessment>,
) -> Response {
    if new.blueprint_id.is_empty() || new.fields.name.is_none() {
        return bad_request("blueprintId and name are required");
    }
    if let Err(problem) = check_assessment(&new.fields) {
        return bad_request(problem);
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match sra::create_assessment(pool, &new.blueprint_id, &new.fields, user_id(&auth)).await {
        Ok(Some(assessment)) => (
            StatusCode::CREATED,
            Json(json!({ "assessment": assessment })),
        )
            .into_response(),
        Ok(None) => not_found("Blueprint"),
        Err(e) => internal_error(e),
    }
}

async fn get_assessment(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match sra::get_assessment(pool, &id).await {
        Ok(Some(assessment)) => Json(json!({ "assessment": assessment })).into_response(),
        Ok(None) => not_found("Assessment"),
        Err(e) => internal_error(e),
    }
}

async fn update_assessment(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(fields): Json<AssessmentFields>,
) -> Response {
    if let Err(problem) = check_assessment(&fields) {
        return bad_request(problem);
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match sra::update_assessment(pool, &id, &fields).await {
        Ok(Some(assessment)) => Json(json!({ "assessment": assessment })).into_response(),
        Ok(None) => not_found("Assessment"),
        Err(e) => internal_error(e),
    }
}

/// POST /api/v1/security/sra/assessments/{id}/generate — score the control
/// results against the blueprint and complete the assessment; `{ assessment }`.
async fn generate_summary(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let generated = async {
        let Some(assessment) = sra::get_assessment(pool, &id).await? else {
            return Ok(None);
        };
        let Some(blueprint) = sra::get_blueprint(pool, &assessment.blueprint_id).await? else {
            return Ok(None);
        };
        let fields = AssessmentFields {
            summary: Some(score(&blueprint.controls, &assessment.control_results)),
            status: Some("completed".into()),
            ..AssessmentFields::default()
        };
        sra::update_assessment(pool, &id, &fields).await
    };
    match generated.await {
        Ok(Some(assessment)) => Json(json!({ "assessment": assessment })).into_response(),
        Ok(None) => not_found("Assessment"),
        Err(e) => internal_error(e),
    }
}

/// How much a partly implemented control counts towards the score.
const PARTIAL_WEIGHT: f64 = 0.5;

/// The most gaps a summary names.
const MAX_GAPS: usize = 10;

/// Score `results` against the blueprint's `controls`. A control without a
/// result is not assessed; what does not apply does not count against the
/// score.
fn score(controls: &[Control], results: &[ControlResult]) -> Summary {
    let status_of: HashMap<&str, &str> = results
        .iter()
        .map(|result| (result.control_id.as_str(), result.status.as_str()))
        .collect();
    let mut summary = Summary {
        total_controls: controls.len() as i64,
        ..Summary::default()
    };
    // Per domain: what is in place, of how many controls.
    let mut domains: BTreeMap<&str, (f64, f64)> = BTreeMap::new();
    for control in controls {
        let status = status_of.get(control.id.as_str()).copied();
        let gap = format!("{} ({})", control.title, control.domain);
        let in_place = match status.unwrap_or("not_assessed") {
            "fully_implemented" => {
                summary.implemented += 1;
                1.0
            }
            "partially_implemented" => {
                summary.partial += 1;
                PARTIAL_WEIGHT
            }
            "not_applicable" => {
                summary.not_applicable += 1;
                1.0
            }
            "not_implemented" => {
                summary.not_implemented += 1;
                if matches!(control.priority.as_str(), "critical" | "high") {
                    summary.top_gaps.push(gap);
                }
                0.0
            }
            _ => {
                if control.priority == "critical" {
                    summary.top_gaps.push(format!("{gap} — not assessed"));
                }
                0.0
            }
        };
        let domain = domains.entry(&control.domain).or_default();
        domain.0 += in_place;
        domain.1 += 1.0;
    }
    summary.top_gaps.truncate(MAX_GAPS);
    summary.domain_scores = domains
        .into_iter()
        .map(|(domain, (in_place, of))| (domain.to_owned(), percent(in_place, of)))
        .collect();
    let applicable = summary.total_controls - summary.not_applicable;
    let in_place = summary.implemented as f64 + summary.partial as f64 * PARTIAL_WEIGHT;
    summary.compliance_score = if applicable > 0 {
        percent(in_place, applicable as f64)
    } else {
        100.0
    };
    summary
}

fn percent(part: f64, whole: f64) -> f64 {
    (part / whole * 100.0).round()
}

// ── Compliance mappings and summary ──────────────────────────────────────────

#[derive(Deserialize)]
struct MappingFilter {
    domain: Option<String>,
    framework: Option<String>,
}

/// GET /api/v1/security/sra/compliance-mappings — `{ mappings }`.
async fn compliance_mappings(
    State(state): State<AppState>,
    Query(filter): Query<MappingFilter>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match sra::list_mappings(pool, filter.domain.as_deref(), filter.framework.as_deref()).await {
        Ok(mappings) => Json(json!({ "mappings": mappings })).into_response(),
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/security/sra/summary — `{ summary }`, the shared
/// `SraExecutiveSummary`.
async fn executive_summary(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let read = async {
        let totals = sra::totals(pool).await?;
        let (recent, _) = sra::list_assessments(pool, None, None, 5, 0).await?;
        Ok((totals, recent))
    };
    let (totals, recent) = match read.await {
        Ok(read) => read,
        Err(e) => return internal_error(e),
    };
    let mut top_gaps: Vec<&String> = Vec::new();
    for gap in recent
        .iter()
        .filter_map(|assessment| assessment.summary.as_ref())
        .flat_map(|summary| &summary.top_gaps)
    {
        if top_gaps.len() < MAX_GAPS && !top_gaps.contains(&gap) {
            top_gaps.push(gap);
        }
    }
    Json(json!({
        "summary": {
            "totalBlueprints": totals.blueprints,
            "totalAssessments": totals.assessments,
            "avgComplianceScore": totals.average_score,
            "byProvider": totals.by_provider,
            "byFramework": totals.by_framework,
            "topGaps": top_gaps,
            "recentAssessments": recent,
        }
    }))
    .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn control(id: &str, domain: &str, priority: &str) -> Control {
        serde_json::from_value(json!({
            "id": id, "domain": domain, "title": format!("Control {id}"), "description": "",
            "priority": priority,
        }))
        .unwrap()
    }

    fn result(id: &str, status: &str) -> ControlResult {
        serde_json::from_value(json!({ "controlId": id, "status": status })).unwrap()
    }

    #[test]
    fn an_assessment_is_scored_as_the_ts_gateway_did() {
        let controls = [
            control("a", "identity_access", "critical"),
            control("b", "identity_access", "medium"),
            control("c", "network_security", "high"),
            control("d", "network_security", "critical"),
            control("e", "network_security", "low"),
        ];
        let results = [
            result("a", "fully_implemented"),
            result("b", "partially_implemented"),
            result("c", "not_implemented"),
            result("e", "not_applicable"),
            result("unknown", "fully_implemented"),
        ];
        let summary = score(&controls, &results);
        assert_eq!(summary.total_controls, 5);
        assert_eq!(
            (
                summary.implemented,
                summary.partial,
                summary.not_implemented,
                summary.not_applicable
            ),
            (1, 1, 1, 1)
        );
        // 1.5 of the four that apply.
        assert_eq!(summary.compliance_score, 38.0);
        assert_eq!(summary.domain_scores["identity_access"], 75.0);
        assert_eq!(summary.domain_scores["network_security"], 33.0);
        assert_eq!(
            summary.top_gaps,
            [
                "Control c (network_security)",
                "Control d (network_security) — not assessed"
            ]
        );
    }

    #[test]
    fn nothing_that_applies_is_all_in_place() {
        assert_eq!(score(&[], &[]).compliance_score, 100.0);
    }
}
