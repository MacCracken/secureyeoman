//! Security reference architecture storage — `security.sra_blueprints`,
//! `sra_assessments` and `sra_compliance_mappings`.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use sqlx::PgPool;
use sqlx::types::Json;

/// The blueprints and compliance mappings that come with SecureYeoman: AWS
/// SRA, CISA's zero trust TRA and Microsoft's MCRA, as the TS gateway's
/// `sra-manager.ts` had them.
const BUILTINS: &str = include_str!("sra_seed.json");

/// Bring the built-in blueprints and mappings up to date.
pub async fn seed_builtins(pool: &PgPool) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO security.sra_blueprints
           (id, name, description, provider, framework, controls, status, is_builtin, metadata,
            created_by, created_at, updated_at)
         SELECT b ->> 'id', b ->> 'name', b ->> 'description', b ->> 'provider',
                b ->> 'framework', b -> 'controls', 'active', true, b -> 'metadata', 'system',
                $2, $2
         FROM jsonb_array_elements($1::jsonb -> 'blueprints') b
         ON CONFLICT (id) DO UPDATE SET
           name = EXCLUDED.name, description = EXCLUDED.description,
           controls = EXCLUDED.controls, metadata = EXCLUDED.metadata,
           updated_at = EXCLUDED.updated_at
         WHERE sra_blueprints.metadata IS DISTINCT FROM EXCLUDED.metadata",
    )
    .bind(BUILTINS)
    .bind(chrono::Utc::now().timestamp_millis())
    .execute(pool)
    .await?;
    sqlx::query(
        "INSERT INTO security.sra_compliance_mappings
           (domain, framework, control_id, control_title, description)
         SELECT m ->> 'domain', m ->> 'framework', m ->> 'controlId', m ->> 'controlTitle',
                m ->> 'description'
         FROM jsonb_array_elements($1::jsonb -> 'mappings') m
         ON CONFLICT (domain, framework, control_id) DO UPDATE SET
           control_title = EXCLUDED.control_title, description = EXCLUDED.description",
    )
    .bind(BUILTINS)
    .execute(pool)
    .await?;
    Ok(())
}

// ── Blueprints ───────────────────────────────────────────────────────────────

/// One control of a blueprint, as the shared `SraControl`.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Control {
    pub id: String,
    pub domain: String,
    pub title: String,
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub implementation_guidance: Option<String>,
    #[serde(default = "medium")]
    pub priority: String,
    #[serde(default)]
    pub compliance_mappings: Vec<serde_json::Value>,
    #[serde(default)]
    pub iac_snippets: Vec<serde_json::Value>,
    #[serde(default)]
    pub dependencies: Vec<String>,
    #[serde(default)]
    pub tags: Vec<String>,
}

fn medium() -> String {
    "medium".into()
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct SraBlueprintRow {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub org_id: Option<String>,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub provider: String,
    pub framework: String,
    pub controls: Json<Vec<Control>>,
    pub status: String,
    pub is_builtin: Option<bool>,
    pub metadata: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_by: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// What a create or an update names; an update leaves the rest as it is.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BlueprintFields {
    pub name: Option<String>,
    pub description: Option<String>,
    pub provider: Option<String>,
    pub framework: Option<String>,
    pub controls: Option<Vec<Control>>,
    pub status: Option<String>,
    pub metadata: Option<serde_json::Map<String, serde_json::Value>>,
}

#[derive(Debug, Default, Deserialize)]
pub struct BlueprintFilter {
    pub provider: Option<String>,
    pub framework: Option<String>,
    pub status: Option<String>,
}

/// Matching blueprints, newest first, and how many match in all.
pub async fn list_blueprints(
    pool: &PgPool,
    filter: &BlueprintFilter,
    limit: i64,
    offset: i64,
) -> Result<(Vec<SraBlueprintRow>, i64), sqlx::Error> {
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM security.sra_blueprints
         WHERE ($1::text IS NULL OR provider = $1) AND ($2::text IS NULL OR framework = $2)
           AND ($3::text IS NULL OR status = $3)",
    )
    .bind(&filter.provider)
    .bind(&filter.framework)
    .bind(&filter.status)
    .fetch_one(pool)
    .await?;
    let rows = sqlx::query_as::<_, SraBlueprintRow>(
        "SELECT * FROM security.sra_blueprints
         WHERE ($1::text IS NULL OR provider = $1) AND ($2::text IS NULL OR framework = $2)
           AND ($3::text IS NULL OR status = $3)
         ORDER BY created_at DESC, id LIMIT $4 OFFSET $5",
    )
    .bind(&filter.provider)
    .bind(&filter.framework)
    .bind(&filter.status)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

pub async fn get_blueprint(
    pool: &PgPool,
    id: &str,
) -> Result<Option<SraBlueprintRow>, sqlx::Error> {
    sqlx::query_as::<_, SraBlueprintRow>("SELECT * FROM security.sra_blueprints WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

pub async fn create_blueprint(
    pool: &PgPool,
    fields: &BlueprintFields,
    created_by: Option<&str>,
) -> Result<SraBlueprintRow, sqlx::Error> {
    sqlx::query_as::<_, SraBlueprintRow>(
        "INSERT INTO security.sra_blueprints
           (id, name, description, provider, framework, controls, status, metadata, created_by,
            created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, COALESCE($6, '[]'::jsonb), COALESCE($7, 'draft'),
                 COALESCE($8, '{}'::jsonb), $9, $10, $10)
         RETURNING *",
    )
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(&fields.name)
    .bind(&fields.description)
    .bind(&fields.provider)
    .bind(&fields.framework)
    .bind(fields.controls.as_ref().map(Json))
    .bind(&fields.status)
    .bind(fields.metadata.as_ref().map(Json))
    .bind(created_by)
    .bind(chrono::Utc::now().timestamp_millis())
    .fetch_one(pool)
    .await
}

pub async fn update_blueprint(
    pool: &PgPool,
    id: &str,
    fields: &BlueprintFields,
) -> Result<Option<SraBlueprintRow>, sqlx::Error> {
    sqlx::query_as::<_, SraBlueprintRow>(
        "UPDATE security.sra_blueprints SET
           name = COALESCE($2, name), description = COALESCE($3, description),
           provider = COALESCE($4, provider), framework = COALESCE($5, framework),
           controls = COALESCE($6, controls), status = COALESCE($7, status),
           metadata = COALESCE($8, metadata), updated_at = $9
         WHERE id = $1 RETURNING *",
    )
    .bind(id)
    .bind(&fields.name)
    .bind(&fields.description)
    .bind(&fields.provider)
    .bind(&fields.framework)
    .bind(fields.controls.as_ref().map(Json))
    .bind(&fields.status)
    .bind(fields.metadata.as_ref().map(Json))
    .bind(chrono::Utc::now().timestamp_millis())
    .fetch_optional(pool)
    .await
}

/// Delete a blueprint, and with it its assessments.
pub async fn delete_blueprint(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM security.sra_blueprints WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}

// ── Assessments ──────────────────────────────────────────────────────────────

/// How far one control is in place, as the shared `SraControlResult`.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlResult {
    pub control_id: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub evidence: Option<String>,
    #[serde(default)]
    pub remediation_steps: Vec<String>,
}

/// The shared `SraAssessmentSummary`. Scores are percentages.
#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub compliance_score: f64,
    pub total_controls: i64,
    pub implemented: i64,
    pub partial: i64,
    pub not_implemented: i64,
    pub not_applicable: i64,
    pub top_gaps: Vec<String>,
    #[serde(default)]
    pub domain_scores: BTreeMap<String, f64>,
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct SraAssessmentRow {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub org_id: Option<String>,
    pub blueprint_id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub infrastructure_description: Option<String>,
    pub control_results: Json<Vec<ControlResult>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<Json<Summary>>,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub linked_risk_assessment_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_by: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// What a create or an update names; an update leaves the rest as it is.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AssessmentFields {
    pub name: Option<String>,
    pub infrastructure_description: Option<String>,
    pub control_results: Option<Vec<ControlResult>>,
    pub summary: Option<Summary>,
    pub status: Option<String>,
    pub linked_risk_assessment_id: Option<String>,
}

/// Matching assessments, newest first, and how many match in all.
pub async fn list_assessments(
    pool: &PgPool,
    blueprint_id: Option<&str>,
    status: Option<&str>,
    limit: i64,
    offset: i64,
) -> Result<(Vec<SraAssessmentRow>, i64), sqlx::Error> {
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM security.sra_assessments
         WHERE ($1::text IS NULL OR blueprint_id = $1) AND ($2::text IS NULL OR status = $2)",
    )
    .bind(blueprint_id)
    .bind(status)
    .fetch_one(pool)
    .await?;
    let rows = sqlx::query_as::<_, SraAssessmentRow>(
        "SELECT * FROM security.sra_assessments
         WHERE ($1::text IS NULL OR blueprint_id = $1) AND ($2::text IS NULL OR status = $2)
         ORDER BY created_at DESC, id DESC LIMIT $3 OFFSET $4",
    )
    .bind(blueprint_id)
    .bind(status)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

pub async fn get_assessment(
    pool: &PgPool,
    id: &str,
) -> Result<Option<SraAssessmentRow>, sqlx::Error> {
    sqlx::query_as::<_, SraAssessmentRow>("SELECT * FROM security.sra_assessments WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

/// `None` when there is no such blueprint.
pub async fn create_assessment(
    pool: &PgPool,
    blueprint_id: &str,
    fields: &AssessmentFields,
    created_by: Option<&str>,
) -> Result<Option<SraAssessmentRow>, sqlx::Error> {
    sqlx::query_as::<_, SraAssessmentRow>(
        "INSERT INTO security.sra_assessments
           (id, blueprint_id, name, infrastructure_description, control_results, status,
            linked_risk_assessment_id, created_by, created_at, updated_at)
         SELECT $1, id, $3, $4, COALESCE($5, '[]'::jsonb), COALESCE($6, 'in_progress'), $7, $8,
                $9, $9
         FROM security.sra_blueprints WHERE id = $2
         RETURNING *",
    )
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(blueprint_id)
    .bind(&fields.name)
    .bind(&fields.infrastructure_description)
    .bind(fields.control_results.as_ref().map(Json))
    .bind(&fields.status)
    .bind(&fields.linked_risk_assessment_id)
    .bind(created_by)
    .bind(chrono::Utc::now().timestamp_millis())
    .fetch_optional(pool)
    .await
}

pub async fn update_assessment(
    pool: &PgPool,
    id: &str,
    fields: &AssessmentFields,
) -> Result<Option<SraAssessmentRow>, sqlx::Error> {
    sqlx::query_as::<_, SraAssessmentRow>(
        "UPDATE security.sra_assessments SET
           name = COALESCE($2, name),
           infrastructure_description = COALESCE($3, infrastructure_description),
           control_results = COALESCE($4, control_results), summary = COALESCE($5, summary),
           status = COALESCE($6, status),
           linked_risk_assessment_id = COALESCE($7, linked_risk_assessment_id), updated_at = $8
         WHERE id = $1 RETURNING *",
    )
    .bind(id)
    .bind(&fields.name)
    .bind(&fields.infrastructure_description)
    .bind(fields.control_results.as_ref().map(Json))
    .bind(fields.summary.as_ref().map(Json))
    .bind(&fields.status)
    .bind(&fields.linked_risk_assessment_id)
    .bind(chrono::Utc::now().timestamp_millis())
    .fetch_optional(pool)
    .await
}

// ── Compliance mappings and summary ──────────────────────────────────────────

/// A control of a compliance framework that covers a domain.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct MappingRow {
    pub domain: String,
    pub framework: String,
    pub control_id: String,
    pub control_title: String,
    pub description: String,
}

pub async fn list_mappings(
    pool: &PgPool,
    domain: Option<&str>,
    framework: Option<&str>,
) -> Result<Vec<MappingRow>, sqlx::Error> {
    sqlx::query_as::<_, MappingRow>(
        "SELECT * FROM security.sra_compliance_mappings
         WHERE ($1::text IS NULL OR domain = $1) AND ($2::text IS NULL OR framework = $2)
         ORDER BY domain, framework, control_id",
    )
    .bind(domain)
    .bind(framework)
    .fetch_all(pool)
    .await
}

/// How many blueprints and assessments there are, and how the assessments
/// score on average.
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct Totals {
    pub blueprints: i64,
    pub by_provider: Json<BTreeMap<String, i64>>,
    pub by_framework: Json<BTreeMap<String, i64>>,
    pub assessments: i64,
    pub average_score: f64,
}

pub async fn totals(pool: &PgPool) -> Result<Totals, sqlx::Error> {
    sqlx::query_as::<_, Totals>(
        "SELECT (SELECT COUNT(*) FROM security.sra_blueprints) AS blueprints,
                COALESCE((SELECT jsonb_object_agg(provider, n) FROM (
                  SELECT provider, COUNT(*) AS n FROM security.sra_blueprints GROUP BY provider) p
                ), '{}'::jsonb) AS by_provider,
                COALESCE((SELECT jsonb_object_agg(framework, n) FROM (
                  SELECT framework, COUNT(*) AS n FROM security.sra_blueprints GROUP BY framework) f
                ), '{}'::jsonb) AS by_framework,
                COUNT(*) AS assessments,
                COALESCE(ROUND(AVG((summary ->> 'complianceScore')::numeric), 1)::float8, 0)
                  AS average_score
         FROM security.sra_assessments",
    )
    .fetch_one(pool)
    .await
}
