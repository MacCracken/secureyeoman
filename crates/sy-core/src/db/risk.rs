//! Risk storage — assessments, external feeds and findings, departments, the
//! risk register and score snapshots in the `risk` schema, in the shapes of
//! the TS `RiskAssessmentStorage` and `DepartmentRiskStorage`.

use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::PgPool;
use sqlx::types::Json;

fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

/// An assessment without its rendered reports (the `report_*` columns),
/// serialized as the TS `RiskAssessment`: unset optionals are omitted.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct AssessmentRow {
    pub id: String,
    pub name: String,
    pub status: String,
    pub assessment_types: Value,
    pub window_days: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub composite_score: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub risk_level: Option<String>,
    pub domain_scores: Value,
    pub findings: Value,
    pub findings_count: i32,
    pub options: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub department_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_by: Option<String>,
    pub created_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Newest-first assessments, optionally with one `status`, and the total.
pub async fn list_assessments(
    pool: &PgPool,
    status: Option<&str>,
    limit: i64,
    offset: i64,
) -> Result<(Vec<AssessmentRow>, i64), sqlx::Error> {
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM risk.assessments WHERE ($1::text IS NULL OR status = $1)",
    )
    .bind(status)
    .fetch_one(pool)
    .await?;
    let rows = sqlx::query_as::<_, AssessmentRow>(
        "SELECT id, name, status, assessment_types, window_days, composite_score, risk_level,
                domain_scores, findings, findings_count, options, department_id, created_by,
                created_at, completed_at, error
         FROM risk.assessments WHERE ($1::text IS NULL OR status = $1)
         ORDER BY created_at DESC LIMIT $2 OFFSET $3",
    )
    .bind(status)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

pub async fn get_assessment(pool: &PgPool, id: &str) -> Result<Option<AssessmentRow>, sqlx::Error> {
    sqlx::query_as::<_, AssessmentRow>(
        "SELECT id, name, status, assessment_types, window_days, composite_score, risk_level,
                domain_scores, findings, findings_count, options, department_id, created_by,
                created_at, completed_at, error
         FROM risk.assessments WHERE id = $1",
    )
    .bind(id)
    .fetch_optional(pool)
    .await
}

pub async fn delete_assessment(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM risk.assessments WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct DepartmentRow {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub mission: Option<String>,
    pub objectives: Option<Value>,
    pub parent_id: Option<String>,
    pub team_id: Option<String>,
    pub risk_appetite: Option<Value>,
    pub compliance_targets: Option<Value>,
    pub metadata: Option<Value>,
    pub tenant_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

impl DepartmentRow {
    /// The TS `Department` shape, with its defaults for NULL JSON columns.
    pub fn to_json(&self) -> Value {
        let array_or_empty = |v: &Option<Value>| match v {
            Some(Value::Array(items)) => Value::Array(items.clone()),
            _ => json!([]),
        };
        let mut department = json!({
            "id": self.id,
            "name": self.name,
            "objectives": array_or_empty(&self.objectives),
            "riskAppetite": self.risk_appetite.clone().unwrap_or_else(|| json!({
                "security": 50,
                "operational": 50,
                "financial": 50,
                "compliance": 50,
                "reputational": 50,
            })),
            "complianceTargets": array_or_empty(&self.compliance_targets),
            "metadata": self.metadata.clone().unwrap_or_else(|| json!({})),
            "createdAt": self.created_at,
            "updatedAt": self.updated_at,
        });
        for (key, value) in [
            ("description", &self.description),
            ("mission", &self.mission),
            ("parentId", &self.parent_id),
            ("teamId", &self.team_id),
            ("tenantId", &self.tenant_id),
        ] {
            if let Some(value) = value {
                department[key] = Value::String(value.clone());
            }
        }
        department
    }
}

/// Which departments to list by parent.
#[derive(Debug, Clone, Copy)]
pub enum ParentFilter<'a> {
    Any,
    /// Top-level departments only.
    Root,
    Of(&'a str),
}

/// Departments by name, filtered by parent, and the total.
pub async fn list_departments(
    pool: &PgPool,
    parent: ParentFilter<'_>,
    limit: i64,
    offset: i64,
) -> Result<(Vec<DepartmentRow>, i64), sqlx::Error> {
    let (roots_only, parent_id) = match parent {
        ParentFilter::Any => (false, None),
        ParentFilter::Root => (true, None),
        ParentFilter::Of(id) => (false, Some(id)),
    };
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM risk.departments
         WHERE (NOT $1 OR parent_id IS NULL) AND ($2::text IS NULL OR parent_id = $2)",
    )
    .bind(roots_only)
    .bind(parent_id)
    .fetch_one(pool)
    .await?;
    let rows = sqlx::query_as::<_, DepartmentRow>(
        "SELECT id, name, description, mission, objectives, parent_id, team_id, risk_appetite,
                compliance_targets, metadata, tenant_id, created_at, updated_at
         FROM risk.departments
         WHERE (NOT $1 OR parent_id IS NULL) AND ($2::text IS NULL OR parent_id = $2)
         ORDER BY name ASC, id ASC LIMIT $3 OFFSET $4",
    )
    .bind(roots_only)
    .bind(parent_id)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

/// Input for [`create_department`] and [`update_department`]; a field left
/// `None` takes its default, or keeps its value on update.
#[derive(Debug, Default)]
pub struct DepartmentFields {
    pub name: Option<String>,
    pub description: Option<String>,
    pub mission: Option<String>,
    pub objectives: Option<Value>,
    pub parent_id: Option<String>,
    pub team_id: Option<String>,
    pub risk_appetite: Option<Value>,
    pub compliance_targets: Option<Value>,
    pub metadata: Option<Value>,
}

/// Unset JSON fields take the table's defaults.
pub async fn create_department(
    pool: &PgPool,
    fields: &DepartmentFields,
) -> Result<DepartmentRow, sqlx::Error> {
    sqlx::query_as::<_, DepartmentRow>(
        "INSERT INTO risk.departments
           (id, name, description, mission, objectives, parent_id, team_id, risk_appetite,
            compliance_targets, metadata, created_at, updated_at)
         VALUES ($1, $2, $3, $4, COALESCE($5, '[]'::jsonb), $6, $7,
                 COALESCE($8, '{\"security\": 50, \"operational\": 50, \"financial\": 50,
                                \"compliance\": 50, \"reputational\": 50}'::jsonb),
                 COALESCE($9, '[]'::jsonb), COALESCE($10, '{}'::jsonb), $11, $11)
         RETURNING *",
    )
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(&fields.name)
    .bind(&fields.description)
    .bind(&fields.mission)
    .bind(&fields.objectives)
    .bind(&fields.parent_id)
    .bind(&fields.team_id)
    .bind(&fields.risk_appetite)
    .bind(&fields.compliance_targets)
    .bind(&fields.metadata)
    .bind(now_ms())
    .fetch_one(pool)
    .await
}

pub async fn get_department(pool: &PgPool, id: &str) -> Result<Option<DepartmentRow>, sqlx::Error> {
    sqlx::query_as::<_, DepartmentRow>("SELECT * FROM risk.departments WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

pub async fn update_department(
    pool: &PgPool,
    id: &str,
    fields: &DepartmentFields,
) -> Result<Option<DepartmentRow>, sqlx::Error> {
    sqlx::query_as::<_, DepartmentRow>(
        "UPDATE risk.departments SET
           name = COALESCE($2, name),
           description = COALESCE($3, description),
           mission = COALESCE($4, mission),
           objectives = COALESCE($5, objectives),
           parent_id = COALESCE($6, parent_id),
           team_id = COALESCE($7, team_id),
           risk_appetite = COALESCE($8, risk_appetite),
           compliance_targets = COALESCE($9, compliance_targets),
           metadata = COALESCE($10, metadata),
           updated_at = $11
         WHERE id = $1 RETURNING *",
    )
    .bind(id)
    .bind(&fields.name)
    .bind(&fields.description)
    .bind(&fields.mission)
    .bind(&fields.objectives)
    .bind(&fields.parent_id)
    .bind(&fields.team_id)
    .bind(&fields.risk_appetite)
    .bind(&fields.compliance_targets)
    .bind(&fields.metadata)
    .bind(now_ms())
    .fetch_optional(pool)
    .await
}

/// Deletes a department with its register entries and scores (cascade).
pub async fn delete_department(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM risk.departments WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}

// ── Risk register ────────────────────────────────────────────────────────

/// Clients iterate these nullable columns, so NULL is sent as `[]`.
fn array_or_empty<S: serde::Serializer>(
    value: &Option<Value>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    match value {
        Some(Value::Array(items)) => items.serialize(serializer),
        _ => serializer.collect_seq(std::iter::empty::<Value>()),
    }
}

/// A register entry, serialized as the TS `RegisterEntry`.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct RegisterEntryRow {
    pub id: String,
    pub department_id: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub category: String,
    pub severity: String,
    pub likelihood: i32,
    pub impact: i32,
    /// Generated by the table: likelihood × impact.
    pub risk_score: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
    #[serde(serialize_with = "array_or_empty")]
    pub mitigations: Option<Value>,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub due_date: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_ref: Option<String>,
    #[serde(serialize_with = "array_or_empty")]
    pub evidence_refs: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tenant_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_by: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub closed_at: Option<i64>,
}

/// Input for [`create_register_entry`] and [`update_register_entry`].
#[derive(Debug, Default)]
pub struct RegisterFields {
    pub title: Option<String>,
    pub description: Option<String>,
    pub category: Option<String>,
    pub severity: Option<String>,
    pub likelihood: Option<i32>,
    pub impact: Option<i32>,
    pub owner: Option<String>,
    pub mitigations: Option<Value>,
    pub status: Option<String>,
    pub due_date: Option<DateTime<Utc>>,
    pub source: Option<String>,
    pub source_ref: Option<String>,
    pub evidence_refs: Option<Vec<String>>,
}

pub async fn create_register_entry(
    pool: &PgPool,
    department_id: &str,
    fields: &RegisterFields,
    created_by: Option<&str>,
) -> Result<RegisterEntryRow, sqlx::Error> {
    sqlx::query_as::<_, RegisterEntryRow>(
        "INSERT INTO risk.register_entries
           (id, department_id, title, description, category, severity, likelihood, impact, owner,
            mitigations, status, due_date, source, source_ref, evidence_refs, created_by,
            created_at, updated_at, closed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, COALESCE($10, '[]'::jsonb),
                 COALESCE($11, 'open'), $12, $13, $14, COALESCE($15, '[]'::jsonb), $16, $17, $17,
                 CASE WHEN $11 = 'closed' THEN $17::bigint END)
         RETURNING *",
    )
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(department_id)
    .bind(&fields.title)
    .bind(&fields.description)
    .bind(&fields.category)
    .bind(&fields.severity)
    .bind(fields.likelihood)
    .bind(fields.impact)
    .bind(&fields.owner)
    .bind(&fields.mitigations)
    .bind(&fields.status)
    .bind(fields.due_date)
    .bind(&fields.source)
    .bind(&fields.source_ref)
    .bind(fields.evidence_refs.as_ref().map(Json))
    .bind(created_by)
    .bind(now_ms())
    .fetch_one(pool)
    .await
}

pub async fn get_register_entry(
    pool: &PgPool,
    id: &str,
) -> Result<Option<RegisterEntryRow>, sqlx::Error> {
    sqlx::query_as::<_, RegisterEntryRow>("SELECT * FROM risk.register_entries WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

/// `closed_at` follows the status, which TS left unset.
pub async fn update_register_entry(
    pool: &PgPool,
    id: &str,
    fields: &RegisterFields,
) -> Result<Option<RegisterEntryRow>, sqlx::Error> {
    sqlx::query_as::<_, RegisterEntryRow>(
        "UPDATE risk.register_entries SET
           title = COALESCE($2, title),
           description = COALESCE($3, description),
           category = COALESCE($4, category),
           severity = COALESCE($5, severity),
           likelihood = COALESCE($6, likelihood),
           impact = COALESCE($7, impact),
           owner = COALESCE($8, owner),
           mitigations = COALESCE($9, mitigations),
           status = COALESCE($10, status),
           due_date = COALESCE($11, due_date),
           source = COALESCE($12, source),
           source_ref = COALESCE($13, source_ref),
           evidence_refs = COALESCE($14, evidence_refs),
           closed_at = CASE WHEN COALESCE($10, status) = 'closed' THEN COALESCE(closed_at, $15) END,
           updated_at = $15
         WHERE id = $1 RETURNING *",
    )
    .bind(id)
    .bind(&fields.title)
    .bind(&fields.description)
    .bind(&fields.category)
    .bind(&fields.severity)
    .bind(fields.likelihood)
    .bind(fields.impact)
    .bind(&fields.owner)
    .bind(&fields.mitigations)
    .bind(&fields.status)
    .bind(fields.due_date)
    .bind(&fields.source)
    .bind(&fields.source_ref)
    .bind(fields.evidence_refs.as_ref().map(Json))
    .bind(now_ms())
    .fetch_optional(pool)
    .await
}

pub async fn delete_register_entry(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM risk.register_entries WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterFilter {
    pub department_id: Option<String>,
    pub status: Option<String>,
    pub category: Option<String>,
    pub severity: Option<String>,
    pub owner: Option<String>,
    #[serde(default)]
    pub overdue: bool,
}

/// Register entries, highest risk first, and the total.
pub async fn list_register_entries(
    pool: &PgPool,
    filter: &RegisterFilter,
    limit: i64,
    offset: i64,
) -> Result<(Vec<RegisterEntryRow>, i64), sqlx::Error> {
    macro_rules! matching {
        ($select:literal, $order:literal) => {
            concat!(
                $select,
                " FROM risk.register_entries
                 WHERE ($1::text IS NULL OR department_id = $1)
                   AND ($2::text IS NULL OR status = $2)
                   AND ($3::text IS NULL OR category = $3)
                   AND ($4::text IS NULL OR severity = $4)
                   AND ($5::text IS NULL OR owner = $5)
                   AND (NOT $6 OR (due_date < now() AND status IN ('open', 'in_progress')))",
                $order
            )
        };
    }
    let total: i64 = sqlx::query_scalar(matching!("SELECT COUNT(*)", ""))
        .bind(&filter.department_id)
        .bind(&filter.status)
        .bind(&filter.category)
        .bind(&filter.severity)
        .bind(&filter.owner)
        .bind(filter.overdue)
        .fetch_one(pool)
        .await?;
    let rows = sqlx::query_as::<_, RegisterEntryRow>(matching!(
        "SELECT *",
        " ORDER BY risk_score DESC, created_at DESC LIMIT $7 OFFSET $8"
    ))
    .bind(&filter.department_id)
    .bind(&filter.status)
    .bind(&filter.category)
    .bind(&filter.severity)
    .bind(&filter.owner)
    .bind(filter.overdue)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

/// A department's register in numbers. Open means not closed, mitigated,
/// accepted or transferred.
#[derive(Debug, Clone, Default, sqlx::FromRow)]
pub struct RegisterStats {
    pub open: i64,
    pub overdue: i64,
    pub critical: i64,
}

pub async fn register_stats(
    pool: &PgPool,
    department_id: &str,
) -> Result<RegisterStats, sqlx::Error> {
    sqlx::query_as::<_, RegisterStats>(
        "SELECT COUNT(*) AS open,
                COUNT(*) FILTER (WHERE due_date < now()) AS overdue,
                COUNT(*) FILTER (WHERE severity = 'critical') AS critical
         FROM risk.register_entries
         WHERE department_id = $1 AND status IN ('open', 'in_progress')",
    )
    .bind(department_id)
    .fetch_one(pool)
    .await
}

// ── Scores ───────────────────────────────────────────────────────────────

/// A domain whose score is over the department's appetite for it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppetiteBreach {
    pub domain: String,
    pub score: f64,
    pub threshold: f64,
}

/// A score snapshot, serialized as the TS `DepartmentScore`.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct DepartmentScoreRow {
    pub id: String,
    pub department_id: String,
    pub scored_at: DateTime<Utc>,
    pub overall_score: f64,
    #[sqlx(json)]
    pub domain_scores: BTreeMap<String, f64>,
    pub open_risks: i32,
    pub overdue_risks: i32,
    #[sqlx(json)]
    pub appetite_breaches: Vec<AppetiteBreach>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assessment_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tenant_id: Option<String>,
    pub created_at: i64,
}

/// `risk.department_scores` with its nullable columns defaulted and the
/// NUMERIC score as a float.
macro_rules! score_columns {
    () => {
        "id, department_id, scored_at, COALESCE(overall_score, 0)::float8 AS overall_score,
         COALESCE(domain_scores, '{}'::jsonb) AS domain_scores,
         COALESCE(open_risks, 0) AS open_risks, COALESCE(overdue_risks, 0) AS overdue_risks,
         COALESCE(appetite_breaches, '[]'::jsonb) AS appetite_breaches,
         assessment_id, tenant_id, created_at"
    };
}

/// The domains of `scores` over their limit in a department's `appetite`.
fn appetite_breaches(scores: &BTreeMap<String, f64>, appetite: &Value) -> Vec<AppetiteBreach> {
    scores
        .iter()
        .filter_map(|(domain, &score)| {
            let threshold = appetite.get(domain)?.as_f64()?;
            (score > threshold).then(|| AppetiteBreach {
                domain: domain.clone(),
                score,
                threshold,
            })
        })
        .collect()
}

/// Score a department from its open register entries and record the result.
/// A domain (category) scores the mean of its risk scores on a 0-100 scale
/// (one risk is at most 25), the department the mean of its domains.
pub async fn snapshot_department(
    pool: &PgPool,
    department: &DepartmentRow,
    assessment_id: Option<&str>,
) -> Result<DepartmentScoreRow, sqlx::Error> {
    let stats = register_stats(pool, &department.id).await?;
    let domain_scores: BTreeMap<String, f64> = sqlx::query_as::<_, (String, f64)>(
        "SELECT category, LEAST(100, AVG(risk_score) * 4)::float8
         FROM risk.register_entries
         WHERE department_id = $1 AND status IN ('open', 'in_progress')
         GROUP BY category",
    )
    .bind(&department.id)
    .fetch_all(pool)
    .await?
    .into_iter()
    .collect();
    let overall = if domain_scores.is_empty() {
        0.0
    } else {
        domain_scores.values().sum::<f64>() / domain_scores.len() as f64
    };
    let breaches = appetite_breaches(
        &domain_scores,
        department.risk_appetite.as_ref().unwrap_or(&Value::Null),
    );
    sqlx::query_as::<_, DepartmentScoreRow>(concat!(
        "INSERT INTO risk.department_scores
           (id, department_id, overall_score, domain_scores, open_risks, overdue_risks,
            appetite_breaches, assessment_id, tenant_id, created_at)
         VALUES ($1, $2, $3::float8::numeric, $4, $5::bigint::int, $6::bigint::int, $7, $8, $9, $10)
         RETURNING ",
        score_columns!()
    ))
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(&department.id)
    .bind(overall)
    .bind(Json(&domain_scores))
    .bind(stats.open)
    .bind(stats.overdue)
    .bind(Json(&breaches))
    .bind(assessment_id)
    .bind(&department.tenant_id)
    .bind(now_ms())
    .fetch_one(pool)
    .await
}

pub async fn latest_score(
    pool: &PgPool,
    department_id: &str,
) -> Result<Option<DepartmentScoreRow>, sqlx::Error> {
    sqlx::query_as::<_, DepartmentScoreRow>(concat!(
        "SELECT ",
        score_columns!(),
        " FROM risk.department_scores WHERE department_id = $1 ORDER BY scored_at DESC LIMIT 1"
    ))
    .bind(department_id)
    .fetch_optional(pool)
    .await
}

/// One point of a department's score history, as the TS `RiskTrendPoint`.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct TrendPoint {
    pub date: DateTime<Utc>,
    pub overall_score: f64,
    pub open_risks: i32,
    pub overdue_risks: i32,
}

/// A department's snapshots of the last `days` days, oldest first (the latest
/// 365 at most).
pub async fn trend(
    pool: &PgPool,
    department_id: &str,
    days: i32,
) -> Result<Vec<TrendPoint>, sqlx::Error> {
    let mut points = sqlx::query_as::<_, TrendPoint>(
        "SELECT scored_at AS date, COALESCE(overall_score::float8, 0) AS overall_score,
                COALESCE(open_risks, 0) AS open_risks, COALESCE(overdue_risks, 0) AS overdue_risks
         FROM risk.department_scores
         WHERE department_id = $1 AND scored_at >= now() - make_interval(days => $2)
         ORDER BY scored_at DESC LIMIT 365",
    )
    .bind(department_id)
    .bind(days)
    .fetch_all(pool)
    .await?;
    points.reverse();
    Ok(points)
}

/// A domain of a department's latest score, as the TS `RiskHeatmapCell`.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct HeatmapCell {
    pub department_id: String,
    pub department_name: String,
    pub domain: String,
    pub score: f64,
    pub threshold: f64,
    pub breached: bool,
}

/// Every department's latest domain scores against its appetite (50 where it
/// names none).
pub async fn heatmap(pool: &PgPool) -> Result<Vec<HeatmapCell>, sqlx::Error> {
    sqlx::query_as::<_, HeatmapCell>(
        "SELECT cells.*, score > threshold AS breached FROM (
           SELECT d.id AS department_id, d.name AS department_name, domain.key AS domain,
                  domain.value::float8 AS score,
                  COALESCE((d.risk_appetite ->> domain.key)::float8, 50) AS threshold
           FROM (SELECT DISTINCT ON (department_id) department_id, domain_scores
                 FROM risk.department_scores ORDER BY department_id, scored_at DESC) latest
           JOIN risk.departments d ON d.id = latest.department_id
           CROSS JOIN LATERAL jsonb_each_text(COALESCE(latest.domain_scores, '{}'::jsonb)) domain
         ) cells ORDER BY department_name, department_id, domain",
    )
    .fetch_all(pool)
    .await
}

/// A department's line in the executive summary. The TS gateway sent
/// `overallScore` and `breached`; the dashboard's table reads `score`,
/// `criticalRisks` and `appetiteBreaches`, so both are given.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct DepartmentSummary {
    pub id: String,
    pub name: String,
    pub overall_score: f64,
    pub score: f64,
    pub open_risks: i64,
    pub critical_risks: i64,
    pub appetite_breaches: i32,
    pub breached: bool,
    #[serde(skip)]
    pub overdue_risks: i64,
    #[serde(skip)]
    pub scored: bool,
}

/// The TS executive summary over all departments.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutiveSummary {
    pub total_departments: usize,
    pub total_open_risks: i64,
    pub total_overdue_risks: i64,
    pub total_critical_risks: i64,
    /// Departments with at least one breach.
    pub appetite_breaches: usize,
    /// Over the departments that have been scored.
    pub average_score: f64,
    pub departments: Vec<DepartmentSummary>,
}

pub async fn executive_summary(pool: &PgPool) -> Result<ExecutiveSummary, sqlx::Error> {
    let departments = sqlx::query_as::<_, DepartmentSummary>(
        "SELECT d.id, d.name,
                COALESCE(s.overall_score, 0)::float8 AS overall_score,
                COALESCE(s.overall_score, 0)::float8 AS score,
                s.id IS NOT NULL AS scored,
                COALESCE(jsonb_array_length(s.appetite_breaches), 0) AS appetite_breaches,
                COALESCE(jsonb_array_length(s.appetite_breaches), 0) > 0 AS breached,
                r.open AS open_risks, r.overdue AS overdue_risks, r.critical AS critical_risks
         FROM risk.departments d
         LEFT JOIN LATERAL (
           SELECT id, overall_score, appetite_breaches FROM risk.department_scores
           WHERE department_id = d.id ORDER BY scored_at DESC LIMIT 1
         ) s ON true
         CROSS JOIN LATERAL (
           SELECT COUNT(*) AS open,
                  COUNT(*) FILTER (WHERE due_date < now()) AS overdue,
                  COUNT(*) FILTER (WHERE severity = 'critical') AS critical
           FROM risk.register_entries
           WHERE department_id = d.id AND status IN ('open', 'in_progress')
         ) r
         ORDER BY d.name, d.id",
    )
    .fetch_all(pool)
    .await?;
    let scored = departments.iter().filter(|d| d.scored).count();
    Ok(ExecutiveSummary {
        total_departments: departments.len(),
        total_open_risks: departments.iter().map(|d| d.open_risks).sum(),
        total_overdue_risks: departments.iter().map(|d| d.overdue_risks).sum(),
        total_critical_risks: departments.iter().map(|d| d.critical_risks).sum(),
        appetite_breaches: departments.iter().filter(|d| d.breached).count(),
        average_score: if scored == 0 {
            0.0
        } else {
            departments.iter().map(|d| d.score).sum::<f64>() / scored as f64
        },
        departments,
    })
}

/// A completed assessment's stored report in one format.
pub struct StoredReport {
    pub status: String,
    pub content: Option<String>,
}

/// The report `format` (`json`, `html`, `markdown` or `csv`) stored with an
/// assessment.
pub async fn assessment_report(
    pool: &PgPool,
    id: &str,
    format: &str,
) -> Result<Option<StoredReport>, sqlx::Error> {
    let row: Option<(String, Option<String>)> = sqlx::query_as(
        "SELECT status, CASE $2 WHEN 'json' THEN jsonb_pretty(report_json)
                                WHEN 'html' THEN report_html
                                WHEN 'markdown' THEN report_markdown
                                WHEN 'csv' THEN report_csv END
         FROM risk.assessments WHERE id = $1",
    )
    .bind(id)
    .bind(format)
    .fetch_optional(pool)
    .await?;
    Ok(row.map(|(status, content)| StoredReport { status, content }))
}

// ── External feeds and findings ──────────────────────────────────────────

/// An external feed, serialized as the TS `ExternalFeed`.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct FeedRow {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub source_type: String,
    pub category: String,
    pub enabled: bool,
    pub config: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_ingested_at: Option<i64>,
    pub record_count: i32,
    pub created_at: i64,
    pub updated_at: i64,
}

pub async fn list_feeds(pool: &PgPool) -> Result<Vec<FeedRow>, sqlx::Error> {
    sqlx::query_as::<_, FeedRow>("SELECT * FROM risk.external_feeds ORDER BY created_at DESC")
        .fetch_all(pool)
        .await
}

pub struct NewFeed<'a> {
    pub name: &'a str,
    pub description: Option<&'a str>,
    pub source_type: &'a str,
    pub category: &'a str,
    pub enabled: bool,
    pub config: &'a Value,
}

pub async fn create_feed(pool: &PgPool, feed: &NewFeed<'_>) -> Result<FeedRow, sqlx::Error> {
    sqlx::query_as::<_, FeedRow>(
        "INSERT INTO risk.external_feeds
           (id, name, description, source_type, category, enabled, config, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8) RETURNING *",
    )
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(feed.name)
    .bind(feed.description)
    .bind(feed.source_type)
    .bind(feed.category)
    .bind(feed.enabled)
    .bind(feed.config)
    .bind(now_ms())
    .fetch_one(pool)
    .await
}

/// Deletes a feed and its findings (cascade).
pub async fn delete_feed(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM risk.external_feeds WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}

/// An external finding, serialized as the TS `ExternalFinding`.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct FindingRow {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub feed_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_ref: Option<String>,
    pub category: String,
    pub severity: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub affected_resource: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recommendation: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub evidence: Option<Value>,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub acknowledged_by: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub acknowledged_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_date: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub department_id: Option<String>,
    pub imported_at: i64,
}

/// A finding to store, in its wire shape (TS `CreateExternalFinding`).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewFinding {
    pub feed_id: Option<String>,
    pub source_ref: Option<String>,
    #[serde(default)]
    pub category: String,
    #[serde(default)]
    pub severity: String,
    #[serde(default)]
    pub title: String,
    pub description: Option<String>,
    pub affected_resource: Option<String>,
    pub recommendation: Option<String>,
    pub evidence: Option<Value>,
    pub source_date: Option<i64>,
    pub department_id: Option<String>,
}

pub async fn create_finding<'e>(
    executor: impl sqlx::PgExecutor<'e>,
    feed_id: Option<&str>,
    finding: &NewFinding,
) -> Result<FindingRow, sqlx::Error> {
    sqlx::query_as::<_, FindingRow>(
        "INSERT INTO risk.external_findings
           (id, feed_id, source_ref, category, severity, title, description, affected_resource,
            recommendation, evidence, source_date, department_id, imported_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *",
    )
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(feed_id)
    .bind(&finding.source_ref)
    .bind(&finding.category)
    .bind(&finding.severity)
    .bind(&finding.title)
    .bind(&finding.description)
    .bind(&finding.affected_resource)
    .bind(&finding.recommendation)
    .bind(&finding.evidence)
    .bind(finding.source_date)
    .bind(&finding.department_id)
    .bind(now_ms())
    .fetch_one(executor)
    .await
}

/// Add a batch of findings to a feed, all or none, skipping any whose
/// `source_ref` the feed already holds. `(created, skipped)`, or `None` when
/// there is no such feed.
pub async fn ingest_findings(
    pool: &PgPool,
    feed_id: &str,
    findings: &[NewFinding],
) -> Result<Option<(i32, i32)>, sqlx::Error> {
    let mut tx = pool.begin().await?;
    // Locked, so two uploads of the same file cannot both miss a duplicate.
    let feed: Option<String> =
        sqlx::query_scalar("SELECT id FROM risk.external_feeds WHERE id = $1 FOR UPDATE")
            .bind(feed_id)
            .fetch_optional(&mut *tx)
            .await?;
    if feed.is_none() {
        return Ok(None);
    }
    let (mut created, mut skipped) = (0, 0);
    for finding in findings {
        if let Some(source_ref) = finding.source_ref.as_deref().filter(|r| !r.is_empty()) {
            let known: bool = sqlx::query_scalar(
                "SELECT EXISTS (SELECT 1 FROM risk.external_findings
                                WHERE feed_id = $1 AND source_ref = $2)",
            )
            .bind(feed_id)
            .bind(source_ref)
            .fetch_one(&mut *tx)
            .await?;
            if known {
                skipped += 1;
                continue;
            }
        }
        create_finding(&mut *tx, Some(feed_id), finding).await?;
        created += 1;
    }
    if created > 0 {
        sqlx::query(
            "UPDATE risk.external_feeds
             SET record_count = record_count + $2, last_ingested_at = $3, updated_at = $3
             WHERE id = $1",
        )
        .bind(feed_id)
        .bind(created)
        .bind(now_ms())
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(Some((created, skipped)))
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FindingFilter {
    pub feed_id: Option<String>,
    pub status: Option<String>,
    pub severity: Option<String>,
}

/// External findings, latest import first, and the total.
pub async fn list_findings(
    pool: &PgPool,
    filter: &FindingFilter,
    limit: i64,
    offset: i64,
) -> Result<(Vec<FindingRow>, i64), sqlx::Error> {
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM risk.external_findings
         WHERE ($1::text IS NULL OR feed_id = $1) AND ($2::text IS NULL OR status = $2)
           AND ($3::text IS NULL OR severity = $3)",
    )
    .bind(&filter.feed_id)
    .bind(&filter.status)
    .bind(&filter.severity)
    .fetch_one(pool)
    .await?;
    let rows = sqlx::query_as::<_, FindingRow>(
        "SELECT * FROM risk.external_findings
         WHERE ($1::text IS NULL OR feed_id = $1) AND ($2::text IS NULL OR status = $2)
           AND ($3::text IS NULL OR severity = $3)
         ORDER BY imported_at DESC, id DESC LIMIT $4 OFFSET $5",
    )
    .bind(&filter.feed_id)
    .bind(&filter.status)
    .bind(&filter.severity)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

pub async fn acknowledge_finding(
    pool: &PgPool,
    id: &str,
    user_id: Option<&str>,
) -> Result<Option<FindingRow>, sqlx::Error> {
    sqlx::query_as::<_, FindingRow>(
        "UPDATE risk.external_findings
         SET status = 'acknowledged', acknowledged_by = $2, acknowledged_at = $3
         WHERE id = $1 RETURNING *",
    )
    .bind(id)
    .bind(user_id)
    .bind(now_ms())
    .fetch_optional(pool)
    .await
}

pub async fn resolve_finding(pool: &PgPool, id: &str) -> Result<Option<FindingRow>, sqlx::Error> {
    sqlx::query_as::<_, FindingRow>(
        "UPDATE risk.external_findings SET status = 'resolved', resolved_at = $2
         WHERE id = $1 RETURNING *",
    )
    .bind(id)
    .bind(now_ms())
    .fetch_optional(pool)
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn departments_fill_the_ts_defaults() {
        let row = DepartmentRow {
            id: "d1".into(),
            name: "Ops".into(),
            description: None,
            mission: Some("keep it running".into()),
            objectives: None,
            parent_id: None,
            team_id: None,
            risk_appetite: None,
            compliance_targets: Some(json!({"not": "an array"})),
            metadata: None,
            tenant_id: None,
            created_at: 1,
            updated_at: 2,
        };
        let v = row.to_json();
        assert_eq!(v["objectives"], json!([]));
        assert_eq!(v["complianceTargets"], json!([]));
        assert_eq!(v["riskAppetite"]["security"], 50);
        assert_eq!(v["metadata"], json!({}));
        assert_eq!(v["mission"], "keep it running");
        assert!(v.get("description").is_none() && v.get("parentId").is_none());
    }

    #[test]
    fn only_domains_over_their_appetite_breach() {
        let scores = BTreeMap::from([
            ("security".to_string(), 80.0),
            ("financial".to_string(), 50.0),
            // Appetite names no such domain, so nothing is breached.
            ("technology".to_string(), 100.0),
        ]);
        let breaches = appetite_breaches(&scores, &json!({"security": 60, "financial": 50}));
        assert_eq!(
            breaches,
            [AppetiteBreach {
                domain: "security".into(),
                score: 80.0,
                threshold: 60.0
            }]
        );
        assert!(appetite_breaches(&scores, &Value::Null).is_empty());
    }
}
