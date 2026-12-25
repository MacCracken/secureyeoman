//! Risk routes — assessments, external feeds and findings, departments, the
//! risk register, scores and reports, at the TS gateway's paths and in its
//! wire shapes. Running a new assessment needs the TS analysis engine, which
//! this server lacks; appetite breaches are recorded but raise no alert.

use std::collections::BTreeMap;

use axum::extract::{Extension, Path, Query, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch, post};
use axum::{Json, Router};
use chrono::{DateTime, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::PgPool;

use crate::auth::middleware::AuthContext;
use crate::db::risk::{
    self, DepartmentFields, FindingFilter, NewFeed, NewFinding, ParentFilter, RegisterFields,
    RegisterFilter,
};
use crate::routes::Page;
use crate::routes::respond::{
    bad_request, db_unavailable, error, internal_error, not_found, not_implemented,
};
use crate::routes::risk_report::{self, Format, Scorecard};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/risk/assessments",
            get(list_assessments).post(run_assessment),
        )
        .route(
            "/api/v1/risk/assessments/{id}",
            get(get_assessment).delete(delete_assessment),
        )
        .route(
            "/api/v1/risk/assessments/{id}/report/{format}",
            get(assessment_report),
        )
        .route("/api/v1/risk/feeds", get(list_feeds).post(create_feed))
        .route("/api/v1/risk/feeds/{id}", delete(delete_feed))
        .route("/api/v1/risk/feeds/{id}/ingest", post(ingest_findings))
        .route(
            "/api/v1/risk/findings",
            get(list_findings).post(create_finding),
        )
        .route(
            "/api/v1/risk/findings/{id}/acknowledge",
            patch(acknowledge_finding),
        )
        .route("/api/v1/risk/findings/{id}/resolve", patch(resolve_finding))
        .route(
            "/api/v1/risk/departments",
            get(list_departments).post(create_department),
        )
        .route(
            "/api/v1/risk/departments/{id}",
            get(get_department)
                .put(update_department)
                .delete(delete_department),
        )
        .route(
            "/api/v1/risk/departments/{id}/scorecard",
            get(department_scorecard),
        )
        .route(
            "/api/v1/risk/departments/{id}/snapshot",
            post(snapshot_department),
        )
        .route("/api/v1/risk/departments/{id}/trend", get(department_trend))
        .route(
            "/api/v1/risk/register",
            get(list_register).post(create_register_entry),
        )
        .route(
            "/api/v1/risk/register/{id}",
            get(get_register_entry)
                .put(update_register_entry)
                .delete(delete_register_entry),
        )
        .route(
            "/api/v1/risk/register/{id}/close",
            patch(close_register_entry),
        )
        .route("/api/v1/risk/heatmap", get(heatmap))
        .route("/api/v1/risk/summary", get(summary))
        .route(
            "/api/v1/risk/reports/department/{id}",
            get(department_report),
        )
        .route("/api/v1/risk/reports/executive", get(executive_report))
        .route("/api/v1/risk/reports/register", get(register_report))
        .route("/api/v1/risk/config", get(risk_config))
}

const FINDING_SEVERITIES: &[&str] = &["info", "low", "medium", "high", "critical"];
const FEED_CATEGORIES: &[&str] = &["finance", "compliance", "cyber", "other"];
const FEED_SOURCES: &[&str] = &["webhook", "upload", "manual"];
const REGISTER_CATEGORIES: &[&str] = &[
    "security",
    "operational",
    "financial",
    "compliance",
    "reputational",
    "strategic",
    "technology",
    "third_party",
    "environmental",
    "other",
];
const REGISTER_STATUSES: &[&str] = &[
    "open",
    "in_progress",
    "mitigated",
    "accepted",
    "closed",
    "transferred",
];
const REGISTER_SOURCES: &[&str] = &[
    "manual",
    "assessment",
    "scan",
    "audit",
    "incident",
    "external_feed",
    "workflow",
];

fn one_of(field: &str, value: Option<&str>, allowed: &[&str]) -> Result<(), String> {
    match value {
        Some(v) if !allowed.contains(&v) => {
            Err(format!("{field} must be one of: {}", allowed.join(", ")))
        }
        _ => Ok(()),
    }
}

/// `value`, when given, has 1 to `max` characters.
fn length(field: &str, value: Option<&str>, max: usize) -> Result<(), String> {
    match value {
        Some(v) if v.trim().is_empty() || v.chars().count() > max => {
            Err(format!("{field} must be 1-{max} characters"))
        }
        _ => Ok(()),
    }
}

/// A write that names a department or feed that does not exist is the
/// caller's mistake, not a server error.
fn write_error(e: sqlx::Error) -> Response {
    match &e {
        sqlx::Error::Database(db) if db.is_foreign_key_violation() => {
            bad_request("The department, parent department or feed named does not exist")
        }
        _ => internal_error(e),
    }
}

fn caller(auth: &Option<Extension<AuthContext>>) -> Option<&str> {
    auth.as_ref().map(|Extension(a)| a.user_id.as_str())
}

// ── Assessments ──────────────────────────────────────────────────────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListQuery {
    status: Option<String>,
    parent_id: Option<String>,
}

/// GET /api/v1/risk/assessments — newest first, `?status=` filters;
/// `{ items, total }`.
async fn list_assessments(
    State(state): State<AppState>,
    Query(q): Query<ListQuery>,
    Query(page): Query<Page>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let status = q.status.as_deref().filter(|s| !s.is_empty());
    match risk::list_assessments(pool, status, page.limit(50), page.offset()).await {
        Ok((items, total)) => Json(json!({ "items": items, "total": total })).into_response(),
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/risk/assessments/{id} — `{ assessment }`.
async fn get_assessment(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match risk::get_assessment(pool, &id).await {
        Ok(Some(assessment)) => Json(json!({ "assessment": assessment })).into_response(),
        Ok(None) => not_found("Assessment"),
        Err(e) => internal_error(e),
    }
}

/// POST /api/v1/risk/assessments — running an assessment needs the TS
/// `RiskAssessmentManager` analysis, which is not ported yet.
async fn run_assessment() -> Response {
    not_implemented("Running a risk assessment needs an analysis engine, which sy-core lacks")
}

/// DELETE /api/v1/risk/assessments/{id} — 204, or 404.
async fn delete_assessment(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match risk::delete_assessment(pool, &id).await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => not_found("Assessment"),
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/risk/assessments/{id}/report/{format} — the report stored when
/// the assessment ran.
async fn assessment_report(
    State(state): State<AppState>,
    Path((id, format)): Path<(String, String)>,
) -> Response {
    let content_type = match format.as_str() {
        "json" => "application/json",
        "html" => "text/html; charset=utf-8",
        "markdown" => "text/markdown; charset=utf-8",
        "csv" => "text/csv; charset=utf-8",
        _ => return bad_request("format must be one of: json, html, markdown, csv"),
    };
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match risk::assessment_report(pool, &id, &format).await {
        Ok(None) => not_found("Assessment"),
        Ok(Some(report)) if report.status != "completed" => {
            error(StatusCode::CONFLICT, "Assessment is not yet completed")
        }
        Ok(Some(report)) => match report.content {
            Some(content) => ([(header::CONTENT_TYPE, content_type)], content).into_response(),
            None => not_found("Report"),
        },
        Err(e) => internal_error(e),
    }
}

// ── Feeds and findings ───────────────────────────────────────────────────

/// GET /api/v1/risk/feeds — `{ feeds }`, newest first.
async fn list_feeds(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match risk::list_feeds(pool).await {
        Ok(feeds) => Json(json!({ "feeds": feeds })).into_response(),
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateFeedRequest {
    #[serde(default)]
    name: String,
    description: Option<String>,
    #[serde(default)]
    source_type: String,
    #[serde(default)]
    category: String,
    enabled: Option<bool>,
    config: Option<serde_json::Map<String, Value>>,
}

/// POST /api/v1/risk/feeds — `201 { feed }`.
async fn create_feed(
    State(state): State<AppState>,
    Json(body): Json<CreateFeedRequest>,
) -> Response {
    if let Err(message) = length("name", Some(&body.name), 200)
        .and_then(|()| one_of("sourceType", Some(&body.source_type), FEED_SOURCES))
        .and_then(|()| one_of("category", Some(&body.category), FEED_CATEGORIES))
    {
        return bad_request(message);
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let feed = NewFeed {
        name: &body.name,
        description: body.description.as_deref(),
        source_type: &body.source_type,
        category: &body.category,
        enabled: body.enabled.unwrap_or(true),
        config: &Value::Object(body.config.unwrap_or_default()),
    };
    match risk::create_feed(pool, &feed).await {
        Ok(feed) => (StatusCode::CREATED, Json(json!({ "feed": feed }))).into_response(),
        Err(e) => internal_error(e),
    }
}

/// DELETE /api/v1/risk/feeds/{id} — 204, or 404; its findings go with it.
async fn delete_feed(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match risk::delete_feed(pool, &id).await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => not_found("Feed"),
        Err(e) => internal_error(e),
    }
}

fn check_finding(finding: &NewFinding) -> Result<(), String> {
    if finding.title.trim().is_empty() {
        return Err("title is required".into());
    }
    one_of("category", Some(&finding.category), FEED_CATEGORIES)?;
    one_of("severity", Some(&finding.severity), FINDING_SEVERITIES)
}

/// POST /api/v1/risk/feeds/{id}/ingest — a JSON array of findings, stored all
/// or none; `{ created, skipped }`, skipping known `sourceRef`s.
async fn ingest_findings(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(findings): Json<Vec<NewFinding>>,
) -> Response {
    for (i, finding) in findings.iter().enumerate() {
        if let Err(message) = check_finding(finding) {
            return bad_request(format!("finding {i}: {message}"));
        }
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match risk::ingest_findings(pool, &id, &findings).await {
        Ok(Some((created, skipped))) => {
            Json(json!({ "created": created, "skipped": skipped })).into_response()
        }
        Ok(None) => not_found("Feed"),
        Err(e) => write_error(e),
    }
}

/// GET /api/v1/risk/findings — `{ items, total }`, latest import first;
/// `?feedId=`, `?status=` and `?severity=` filter.
async fn list_findings(
    State(state): State<AppState>,
    Query(filter): Query<FindingFilter>,
    Query(page): Query<Page>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match risk::list_findings(pool, &filter, page.limit(50), page.offset()).await {
        Ok((items, total)) => Json(json!({ "items": items, "total": total })).into_response(),
        Err(e) => internal_error(e),
    }
}

/// POST /api/v1/risk/findings — `201 { finding }`.
async fn create_finding(
    State(state): State<AppState>,
    Json(finding): Json<NewFinding>,
) -> Response {
    if let Err(message) = check_finding(&finding) {
        return bad_request(message);
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match risk::create_finding(pool, finding.feed_id.as_deref(), &finding).await {
        Ok(row) => (StatusCode::CREATED, Json(json!({ "finding": row }))).into_response(),
        Err(e) => write_error(e),
    }
}

/// PATCH /api/v1/risk/findings/{id}/acknowledge — `{ finding }`.
async fn acknowledge_finding(
    State(state): State<AppState>,
    auth: Option<Extension<AuthContext>>,
    Path(id): Path<String>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match risk::acknowledge_finding(pool, &id, caller(&auth)).await {
        Ok(Some(finding)) => Json(json!({ "finding": finding })).into_response(),
        Ok(None) => not_found("Finding"),
        Err(e) => internal_error(e),
    }
}

/// PATCH /api/v1/risk/findings/{id}/resolve — `{ finding }`.
async fn resolve_finding(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match risk::resolve_finding(pool, &id).await {
        Ok(Some(finding)) => Json(json!({ "finding": finding })).into_response(),
        Ok(None) => not_found("Finding"),
        Err(e) => internal_error(e),
    }
}

// ── Departments ──────────────────────────────────────────────────────────

/// GET /api/v1/risk/departments — by name; `?parentId=` narrows to one
/// parent's children (`null` for top-level departments); `{ items, total }`.
async fn list_departments(
    State(state): State<AppState>,
    Query(q): Query<ListQuery>,
    Query(page): Query<Page>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let parent = match q.parent_id.as_deref() {
        None => ParentFilter::Any,
        Some("null") => ParentFilter::Root,
        Some(id) => ParentFilter::Of(id),
    };
    match risk::list_departments(pool, parent, page.limit(20), page.offset()).await {
        Ok((rows, total)) => {
            let items: Vec<_> = rows.iter().map(risk::DepartmentRow::to_json).collect();
            Json(json!({ "items": items, "total": total })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

/// Create and update bodies: `name` is required to create, everything else
/// (and everything on update) is optional.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DepartmentRequest {
    name: Option<String>,
    description: Option<String>,
    mission: Option<String>,
    objectives: Option<Vec<Objective>>,
    parent_id: Option<String>,
    team_id: Option<String>,
    risk_appetite: Option<RiskAppetite>,
    compliance_targets: Option<Vec<ComplianceTarget>>,
    metadata: Option<serde_json::Map<String, Value>>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Objective {
    title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<String>,
    #[serde(default = "medium")]
    priority: String,
}

fn medium() -> String {
    "medium".into()
}

/// The score (0-100) a department tolerates per domain.
#[derive(Serialize, Deserialize)]
#[serde(default)]
struct RiskAppetite {
    security: f64,
    operational: f64,
    financial: f64,
    compliance: f64,
    reputational: f64,
}

impl Default for RiskAppetite {
    fn default() -> Self {
        Self {
            security: 50.0,
            operational: 50.0,
            financial: 50.0,
            compliance: 50.0,
            reputational: 50.0,
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ComplianceTarget {
    framework: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    requirement: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    target_date: Option<String>,
    #[serde(default = "not_started")]
    status: String,
}

fn not_started() -> String {
    "not_started".into()
}

impl DepartmentRequest {
    fn check(&self) -> Result<(), String> {
        length("name", self.name.as_deref(), 200)?;
        for objective in self.objectives.iter().flatten() {
            length("objective title", Some(&objective.title), 200)?;
            one_of(
                "objective priority",
                Some(&objective.priority),
                &["high", "medium", "low"],
            )?;
        }
        for target in self.compliance_targets.iter().flatten() {
            length("framework", Some(&target.framework), 100)?;
            one_of(
                "compliance status",
                Some(&target.status),
                &["not_started", "in_progress", "compliant", "non_compliant"],
            )?;
        }
        if let Some(a) = &self.risk_appetite
            && [
                a.security,
                a.operational,
                a.financial,
                a.compliance,
                a.reputational,
            ]
            .iter()
            .any(|limit| !(0.0..=100.0).contains(limit))
        {
            return Err("riskAppetite values must be between 0 and 100".into());
        }
        Ok(())
    }

    fn into_fields(self) -> DepartmentFields {
        DepartmentFields {
            name: self.name,
            description: self.description,
            mission: self.mission,
            objectives: self.objectives.map(|o| json!(o)),
            parent_id: self.parent_id,
            team_id: self.team_id,
            risk_appetite: self.risk_appetite.map(|a| json!(a)),
            compliance_targets: self.compliance_targets.map(|t| json!(t)),
            metadata: self.metadata.map(Value::Object),
        }
    }
}

/// POST /api/v1/risk/departments — `201 { department }`.
async fn create_department(
    State(state): State<AppState>,
    Json(body): Json<DepartmentRequest>,
) -> Response {
    if body.name.is_none() {
        return bad_request("name is required");
    }
    if let Err(message) = body.check() {
        return bad_request(message);
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match risk::create_department(pool, &body.into_fields()).await {
        Ok(row) => (
            StatusCode::CREATED,
            Json(json!({ "department": row.to_json() })),
        )
            .into_response(),
        Err(e) => write_error(e),
    }
}

/// GET /api/v1/risk/departments/{id} — `{ department }`.
async fn get_department(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match risk::get_department(pool, &id).await {
        Ok(Some(row)) => Json(json!({ "department": row.to_json() })).into_response(),
        Ok(None) => not_found("Department"),
        Err(e) => internal_error(e),
    }
}

/// PUT /api/v1/risk/departments/{id} — partial update; `{ department }`.
async fn update_department(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<DepartmentRequest>,
) -> Response {
    if let Err(message) = body.check() {
        return bad_request(message);
    }
    if body.parent_id.as_deref() == Some(id.as_str()) {
        return bad_request("A department cannot be its own parent");
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match risk::update_department(pool, &id, &body.into_fields()).await {
        Ok(Some(row)) => Json(json!({ "department": row.to_json() })).into_response(),
        Ok(None) => not_found("Department"),
        Err(e) => write_error(e),
    }
}

#[derive(Deserialize)]
struct DeleteQuery {
    #[serde(default)]
    force: bool,
}

/// DELETE /api/v1/risk/departments/{id} — `{ deleted: true }`; 409 while the
/// department has open risks, unless `?force=true`.
async fn delete_department(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(q): Query<DeleteQuery>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    if !q.force {
        match risk::register_stats(pool, &id).await {
            Ok(stats) if stats.open > 0 => {
                return error(
                    StatusCode::CONFLICT,
                    format!(
                        "Cannot delete department with {} open risk entries. Use force=true to override.",
                        stats.open
                    ),
                );
            }
            Ok(_) => {}
            Err(e) => return internal_error(e),
        }
    }
    match risk::delete_department(pool, &id).await {
        Ok(true) => Json(json!({ "deleted": true })).into_response(),
        Ok(false) => not_found("Department"),
        Err(e) => internal_error(e),
    }
}

/// The scorecard of a department, or `None` if there is no such department.
async fn load_scorecard(pool: &PgPool, id: &str) -> Result<Option<Scorecard>, sqlx::Error> {
    let Some(department) = risk::get_department(pool, id).await? else {
        return Ok(None);
    };
    let filter = RegisterFilter {
        department_id: Some(id.to_string()),
        ..Default::default()
    };
    Ok(Some(Scorecard {
        latest_score: risk::latest_score(pool, id).await?,
        stats: risk::register_stats(pool, id).await?,
        top_risks: risk::list_register_entries(pool, &filter, 5, 0).await?.0,
        department,
    }))
}

/// GET /api/v1/risk/departments/{id}/scorecard — `{ scorecard }`.
async fn department_scorecard(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match load_scorecard(pool, &id).await {
        Ok(Some(card)) => Json(json!({ "scorecard": card.to_json() })).into_response(),
        Ok(None) => not_found("Department"),
        Err(e) => internal_error(e),
    }
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotRequest {
    assessment_id: Option<String>,
}

/// POST /api/v1/risk/departments/{id}/snapshot — `201 { score }`; the body is
/// optional.
async fn snapshot_department(
    State(state): State<AppState>,
    Path(id): Path<String>,
    body: Option<Json<SnapshotRequest>>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let assessment = body.and_then(|Json(b)| b.assessment_id);
    let department = match risk::get_department(pool, &id).await {
        Ok(Some(department)) => department,
        Ok(None) => return not_found("Department"),
        Err(e) => return internal_error(e),
    };
    match risk::snapshot_department(pool, &department, assessment.as_deref()).await {
        Ok(score) => (StatusCode::CREATED, Json(json!({ "score": score }))).into_response(),
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
struct TrendQuery {
    days: Option<i32>,
}

/// GET /api/v1/risk/departments/{id}/trend — the last `?days=` (30) of
/// snapshots, oldest first. TS named the list `trend`; the dashboard's chart
/// reads `points`.
async fn department_trend(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(q): Query<TrendQuery>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match risk::trend(pool, &id, q.days.unwrap_or(30).clamp(1, 3650)).await {
        Ok(points) => Json(json!({ "trend": points, "points": points })).into_response(),
        Err(e) => internal_error(e),
    }
}

// ── Register ─────────────────────────────────────────────────────────────

/// GET /api/v1/risk/register — `{ items, total }`, highest risk first;
/// `?departmentId=`, `status`, `category`, `severity`, `owner` and
/// `overdue=true` filter.
async fn list_register(
    State(state): State<AppState>,
    Query(filter): Query<RegisterFilter>,
    Query(page): Query<Page>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match risk::list_register_entries(pool, &filter, page.limit(20), page.offset()).await {
        Ok((items, total)) => Json(json!({ "items": items, "total": total })).into_response(),
        Err(e) => internal_error(e),
    }
}

/// Create and update bodies. `departmentId`, `title`, `category`, `severity`,
/// `likelihood` and `impact` are required to create; an entry cannot move to
/// another department.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RegisterRequest {
    department_id: Option<String>,
    title: Option<String>,
    description: Option<String>,
    category: Option<String>,
    severity: Option<String>,
    likelihood: Option<i32>,
    impact: Option<i32>,
    owner: Option<String>,
    mitigations: Option<Vec<Mitigation>>,
    status: Option<String>,
    due_date: Option<String>,
    source: Option<String>,
    source_ref: Option<String>,
    evidence_refs: Option<Vec<String>>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Mitigation {
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<String>,
    description: String,
    #[serde(default = "planned")]
    status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    owner: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    due_date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    effectiveness: Option<String>,
}

fn planned() -> String {
    "planned".into()
}

/// A calendar date, as the entry form sends it (midnight UTC), or a full
/// RFC 3339 timestamp.
fn parse_due_date(raw: &str) -> Result<DateTime<Utc>, String> {
    if let Ok(date) = raw.parse::<NaiveDate>() {
        return Ok(date.and_time(chrono::NaiveTime::MIN).and_utc());
    }
    DateTime::parse_from_rfc3339(raw)
        .map(|d| d.to_utc())
        .map_err(|_| "dueDate must be a date (YYYY-MM-DD) or an RFC 3339 timestamp".into())
}

impl RegisterRequest {
    fn into_fields(self) -> Result<RegisterFields, String> {
        length("title", self.title.as_deref(), 300)?;
        one_of("category", self.category.as_deref(), REGISTER_CATEGORIES)?;
        one_of("severity", self.severity.as_deref(), FINDING_SEVERITIES)?;
        one_of("status", self.status.as_deref(), REGISTER_STATUSES)?;
        one_of("source", self.source.as_deref(), REGISTER_SOURCES)?;
        if self.owner.as_ref().is_some_and(|o| o.chars().count() > 200) {
            return Err("owner must be at most 200 characters".into());
        }
        for (field, value) in [("likelihood", self.likelihood), ("impact", self.impact)] {
            if value.is_some_and(|v| !(1..=5).contains(&v)) {
                return Err(format!("{field} must be between 1 and 5"));
            }
        }
        for m in self.mitigations.iter().flatten() {
            length("mitigation description", Some(&m.description), 1000)?;
            one_of(
                "mitigation status",
                Some(&m.status),
                &["planned", "in_progress", "implemented", "verified"],
            )?;
            one_of(
                "mitigation effectiveness",
                m.effectiveness.as_deref(),
                &["high", "medium", "low"],
            )?;
        }
        // The form sends an empty string for a date that was not entered.
        let due_date = self.due_date.as_deref().filter(|d| !d.is_empty());
        Ok(RegisterFields {
            due_date: due_date.map(parse_due_date).transpose()?,
            title: self.title,
            description: self.description,
            category: self.category,
            severity: self.severity,
            likelihood: self.likelihood,
            impact: self.impact,
            owner: self.owner,
            mitigations: self.mitigations.map(|m| json!(m)),
            status: self.status,
            source: self.source,
            source_ref: self.source_ref,
            evidence_refs: self.evidence_refs,
        })
    }
}

/// POST /api/v1/risk/register — `201 { entry }`.
async fn create_register_entry(
    State(state): State<AppState>,
    auth: Option<Extension<AuthContext>>,
    Json(mut body): Json<RegisterRequest>,
) -> Response {
    let department = body.department_id.take().unwrap_or_default();
    for (field, missing) in [
        ("departmentId", department.is_empty()),
        ("title", body.title.is_none()),
        ("category", body.category.is_none()),
        ("severity", body.severity.is_none()),
        ("likelihood", body.likelihood.is_none()),
        ("impact", body.impact.is_none()),
    ] {
        if missing {
            return bad_request(format!("{field} is required"));
        }
    }
    let fields = match body.into_fields() {
        Ok(fields) => fields,
        Err(message) => return bad_request(message),
    };
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match risk::create_register_entry(pool, &department, &fields, caller(&auth)).await {
        Ok(entry) => (StatusCode::CREATED, Json(json!({ "entry": entry }))).into_response(),
        Err(e) => write_error(e),
    }
}

/// GET /api/v1/risk/register/{id} — `{ entry }`.
async fn get_register_entry(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match risk::get_register_entry(pool, &id).await {
        Ok(Some(entry)) => Json(json!({ "entry": entry })).into_response(),
        Ok(None) => not_found("Register entry"),
        Err(e) => internal_error(e),
    }
}

/// PUT /api/v1/risk/register/{id} — partial update; `{ entry }`.
async fn update_register_entry(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<RegisterRequest>,
) -> Response {
    let fields = match body.into_fields() {
        Ok(fields) => fields,
        Err(message) => return bad_request(message),
    };
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match risk::update_register_entry(pool, &id, &fields).await {
        Ok(Some(entry)) => Json(json!({ "entry": entry })).into_response(),
        Ok(None) => not_found("Register entry"),
        Err(e) => internal_error(e),
    }
}

/// PATCH /api/v1/risk/register/{id}/close — `{ entry }`, closed; what
/// `secureyeoman risk register close` calls.
async fn close_register_entry(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let closed = RegisterFields {
        status: Some("closed".into()),
        ..Default::default()
    };
    match risk::update_register_entry(pool, &id, &closed).await {
        Ok(Some(entry)) => Json(json!({ "entry": entry })).into_response(),
        Ok(None) => not_found("Register entry"),
        Err(e) => internal_error(e),
    }
}

/// DELETE /api/v1/risk/register/{id} — `{ deleted: true }`.
async fn delete_register_entry(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match risk::delete_register_entry(pool, &id).await {
        Ok(true) => Json(json!({ "deleted": true })).into_response(),
        Ok(false) => not_found("Register entry"),
        Err(e) => internal_error(e),
    }
}

// ── Across departments ───────────────────────────────────────────────────

/// GET /api/v1/risk/heatmap — `{ cells }`.
async fn heatmap(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match risk::heatmap(pool).await {
        Ok(cells) => Json(json!({ "cells": cells })).into_response(),
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/risk/summary — `{ summary }`.
async fn summary(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match risk::executive_summary(pool).await {
        Ok(summary) => Json(json!({ "summary": summary })).into_response(),
        Err(e) => internal_error(e),
    }
}

async fn risk_config() -> Response {
    Json(json!({
        "severityLevels": ["critical", "high", "medium", "low"],
        "categories": ["security", "compliance", "operational", "financial"],
        "autoScoreEnabled": false
    }))
    .into_response()
}

// ── Reports ──────────────────────────────────────────────────────────────

#[derive(Deserialize)]
struct FormatQuery {
    format: Option<String>,
}

fn document(format: Format, content: String) -> Response {
    ([(header::CONTENT_TYPE, format.content_type())], content).into_response()
}

/// GET /api/v1/risk/reports/department/{id} — a scorecard with its 90-day
/// trend as `?format=` json (default), html, md or csv.
async fn department_report(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(q): Query<FormatQuery>,
) -> Response {
    let format = Format::parse(q.format.as_deref());
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let card = match load_scorecard(pool, &id).await {
        Ok(Some(card)) => card,
        Ok(None) => return not_found("Department"),
        Err(e) => return internal_error(e),
    };
    match risk::trend(pool, &id, 90).await {
        Ok(trend) => document(format, risk_report::scorecard(&card, &trend, format)),
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/risk/reports/executive — `?format=` json (default), html or md.
async fn executive_report(State(state): State<AppState>, Query(q): Query<FormatQuery>) -> Response {
    let format = Format::parse(q.format.as_deref());
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let content = async {
        let summary = risk::executive_summary(pool).await?;
        let heatmap = risk::heatmap(pool).await?;
        let mut trends = BTreeMap::new();
        // Only the JSON report carries the trends.
        if format == Format::Json {
            for department in &summary.departments {
                let trend = risk::trend(pool, &department.id, 30).await?;
                trends.insert(department.id.clone(), trend);
            }
        }
        Ok(risk_report::executive(&summary, &heatmap, &trends, format))
    };
    match content.await {
        Ok(Some(content)) => document(format, content),
        Ok(None) => bad_request("CSV format not supported for executive summary"),
        Err(e) => internal_error(e),
    }
}

/// Entries in a register report (the TS limit).
const REGISTER_REPORT_LIMIT: i64 = 10_000;

/// GET /api/v1/risk/reports/register — `?format=` json (default) or csv,
/// filtered like the register.
async fn register_report(
    State(state): State<AppState>,
    Query(q): Query<FormatQuery>,
    Query(filter): Query<RegisterFilter>,
) -> Response {
    let format = Format::parse(q.format.as_deref());
    if !matches!(format, Format::Json | Format::Csv) {
        return bad_request("Register report only supports json and csv formats");
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match risk::list_register_entries(pool, &filter, REGISTER_REPORT_LIMIT, 0).await {
        Ok((entries, _)) => document(
            format,
            risk_report::register(&entries, format == Format::Csv),
        ),
        Err(e) => internal_error(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn due_dates_are_days_or_timestamps() {
        assert_eq!(
            parse_due_date("2026-03-01").unwrap().to_rfc3339(),
            "2026-03-01T00:00:00+00:00"
        );
        assert_eq!(
            parse_due_date("2026-03-01T10:00:00+02:00")
                .unwrap()
                .to_rfc3339(),
            "2026-03-01T08:00:00+00:00"
        );
        assert!(parse_due_date("next week").is_err());
    }
}
