//! Infrastructure-as-code storage — `iac.templates` and `iac.deployments`, as
//! the TS `IacTemplateStore` kept them.

use serde::{Deserialize, Serialize};
use sqlx::PgPool;

/// Terraform for controls of the built-in security blueprints (see
/// [`crate::db::sra`]), as the TS gateway's `iac-sra-populator.ts` had it.
const BUILTINS: &str = include_str!("iac_seed.json");

/// Add the built-in templates that are not there yet.
pub async fn seed_builtins(pool: &PgPool) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO iac.templates
           (id, name, description, tool, cloud_provider, category, version, files, variables, tags,
            sra_control_ids, commit_sha, ref, compiled_at, valid, is_builtin)
         SELECT t ->> 'id', t ->> 'name', t ->> 'description', t ->> 'tool',
                t ->> 'cloudProvider', t ->> 'category', t ->> 'version', t -> 'files',
                t -> 'variables', t -> 'tags', t -> 'sraControlIds', '', '', $2, true, true
         FROM jsonb_array_elements($1::jsonb) t
         ON CONFLICT (id) DO NOTHING",
    )
    .bind(BUILTINS)
    .bind(chrono::Utc::now().timestamp_millis())
    .execute(pool)
    .await?;
    Ok(())
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct IacTemplateRow {
    pub id: String,
    pub name: String,
    pub description: String,
    pub tool: String,
    pub cloud_provider: String,
    pub category: String,
    pub version: String,
    /// Empty in lists, which can hold hundreds of templates.
    pub files: serde_json::Value,
    pub variables: serde_json::Value,
    pub tags: serde_json::Value,
    pub sra_control_ids: serde_json::Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub policy_bundle_name: Option<String>,
    pub commit_sha: String,
    pub r#ref: String,
    pub compiled_at: i64,
    pub valid: bool,
    pub validation_errors: serde_json::Value,
    pub is_builtin: bool,
    pub tenant_id: String,
}

/// Which templates to list; `None` matches all.
#[derive(Debug, Default)]
pub struct TemplateFilter<'a> {
    pub tool: Option<&'a str>,
    pub cloud_provider: Option<&'a str>,
    pub category: Option<&'a str>,
    /// Templates that remediate this security control.
    pub sra_control_id: Option<&'a str>,
}

/// Matching templates without their files, newest first, and how many match
/// in all.
pub async fn list_templates(
    pool: &PgPool,
    filter: &TemplateFilter<'_>,
    limit: i64,
    offset: i64,
) -> Result<(Vec<IacTemplateRow>, i64), sqlx::Error> {
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM iac.templates
         WHERE ($1::text IS NULL OR tool = $1) AND ($2::text IS NULL OR cloud_provider = $2)
           AND ($3::text IS NULL OR category = $3)
           AND ($4::text IS NULL OR sra_control_ids ? $4)",
    )
    .bind(filter.tool)
    .bind(filter.cloud_provider)
    .bind(filter.category)
    .bind(filter.sra_control_id)
    .fetch_one(pool)
    .await?;
    let rows = sqlx::query_as::<_, IacTemplateRow>(
        "SELECT id, name, description, tool, cloud_provider, category, version,
                '[]'::jsonb AS files, variables, tags, sra_control_ids, policy_bundle_name,
                commit_sha, ref, compiled_at, valid, validation_errors, is_builtin, tenant_id
         FROM iac.templates
         WHERE ($1::text IS NULL OR tool = $1) AND ($2::text IS NULL OR cloud_provider = $2)
           AND ($3::text IS NULL OR category = $3)
           AND ($4::text IS NULL OR sra_control_ids ? $4)
         ORDER BY compiled_at DESC, id LIMIT $5 OFFSET $6",
    )
    .bind(filter.tool)
    .bind(filter.cloud_provider)
    .bind(filter.category)
    .bind(filter.sra_control_id)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

pub async fn get_template(pool: &PgPool, id: &str) -> Result<Option<IacTemplateRow>, sqlx::Error> {
    sqlx::query_as::<_, IacTemplateRow>("SELECT * FROM iac.templates WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

pub async fn delete_template(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM iac.templates WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct IacDeploymentRow {
    pub id: String,
    pub template_id: String,
    pub template_name: String,
    pub template_version: String,
    pub status: String,
    #[serde(serialize_with = "crate::privacy::redact::serialize_redacted")]
    pub variables: serde_json::Value,
    pub plan_output: String,
    pub apply_output: String,
    pub errors: serde_json::Value,
    pub resources_created: i32,
    pub resources_modified: i32,
    pub resources_destroyed: i32,
    pub deployed_by: String,
    pub deployed_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous_deployment_id: Option<String>,
    pub tenant_id: String,
}

/// Every deployment, or those of one template, newest first.
pub async fn list_deployments(
    pool: &PgPool,
    template_name: Option<&str>,
    limit: i64,
) -> Result<Vec<IacDeploymentRow>, sqlx::Error> {
    sqlx::query_as::<_, IacDeploymentRow>(
        "SELECT * FROM iac.deployments WHERE $1::text IS NULL OR template_name = $1
         ORDER BY deployed_at DESC, id DESC LIMIT $2",
    )
    .bind(template_name)
    .bind(limit)
    .fetch_all(pool)
    .await
}

pub async fn get_deployment(
    pool: &PgPool,
    id: &str,
) -> Result<Option<IacDeploymentRow>, sqlx::Error> {
    sqlx::query_as::<_, IacDeploymentRow>("SELECT * FROM iac.deployments WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

/// A deployment that something else carried out and reports.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DeploymentReport {
    pub template_id: String,
    pub template_name: String,
    pub template_version: String,
    pub status: String,
    pub variables: serde_json::Map<String, serde_json::Value>,
    pub plan_output: String,
    pub apply_output: String,
    pub resources_created: i32,
    pub resources_modified: i32,
    pub resources_destroyed: i32,
    pub deployed_by: Option<String>,
}

/// How many deployments of a template are kept (TS `retainDeployments`).
const KEPT_DEPLOYMENTS: i64 = 100;

/// Record a deployment, and drop the template's oldest beyond
/// `KEPT_DEPLOYMENTS`.
pub async fn record_deployment(
    pool: &PgPool,
    report: &DeploymentReport,
    deployed_by: &str,
) -> Result<IacDeploymentRow, sqlx::Error> {
    // The DELETE does not see the row being added, so it leaves room for it.
    sqlx::query_as::<_, IacDeploymentRow>(
        "WITH pruned AS (
           DELETE FROM iac.deployments WHERE id IN (
             SELECT id FROM iac.deployments WHERE template_name = $3
             ORDER BY deployed_at DESC, id DESC OFFSET $14 - 1))
         INSERT INTO iac.deployments (id, template_id, template_name, template_version, status,
            variables, plan_output, apply_output, resources_created, resources_modified,
            resources_destroyed, deployed_by, deployed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *",
    )
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(&report.template_id)
    .bind(&report.template_name)
    .bind(&report.template_version)
    .bind(&report.status)
    .bind(sqlx::types::Json(&report.variables))
    .bind(&report.plan_output)
    .bind(&report.apply_output)
    .bind(report.resources_created)
    .bind(report.resources_modified)
    .bind(report.resources_destroyed)
    .bind(deployed_by)
    .bind(chrono::Utc::now().timestamp_millis())
    .bind(KEPT_DEPLOYMENTS)
    .fetch_one(pool)
    .await
}
