//! Policy-as-code storage — the bundles and deployments the TS gateway
//! compiled, in the shapes of its `PolicyBundleStore`.

use serde::Serialize;
use serde_json::Value;
use sqlx::PgPool;

#[derive(Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct BundleRow {
    pub id: String,
    pub metadata: Value,
    pub files: Value,
    pub commit_sha: String,
    #[serde(rename = "ref")]
    #[sqlx(rename = "ref")]
    pub git_ref: String,
    pub compiled_at: i64,
    pub valid: bool,
    pub validation_errors: Value,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct DeploymentRow {
    pub id: String,
    pub bundle_id: String,
    pub bundle_name: String,
    pub bundle_version: String,
    pub status: String,
    pub deployed_by: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pr_number: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pr_url: Option<String>,
    pub commit_sha: String,
    pub policy_count: i32,
    pub error_count: i32,
    pub errors: Value,
    pub deployed_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous_deployment_id: Option<String>,
    pub tenant_id: String,
}

/// Newest bundles first, optionally of one name, with their files left out,
/// and the total.
pub async fn list_bundles(
    pool: &PgPool,
    name: Option<&str>,
    limit: i64,
    offset: i64,
) -> Result<(Vec<BundleRow>, i64), sqlx::Error> {
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM policy_as_code.bundles
         WHERE ($1::text IS NULL OR metadata->>'name' = $1)",
    )
    .bind(name)
    .fetch_one(pool)
    .await?;
    let rows = sqlx::query_as::<_, BundleRow>(
        "SELECT id, metadata, '[]'::jsonb AS files, commit_sha, ref, compiled_at, valid,
                validation_errors
         FROM policy_as_code.bundles
         WHERE ($1::text IS NULL OR metadata->>'name' = $1)
         ORDER BY compiled_at DESC, id DESC
         LIMIT $2 OFFSET $3",
    )
    .bind(name)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

pub async fn get_bundle(pool: &PgPool, id: &str) -> Result<Option<BundleRow>, sqlx::Error> {
    sqlx::query_as::<_, BundleRow>(
        "SELECT id, metadata, files, commit_sha, ref, compiled_at, valid, validation_errors
         FROM policy_as_code.bundles WHERE id = $1",
    )
    .bind(id)
    .fetch_optional(pool)
    .await
}

pub async fn delete_bundle(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM policy_as_code.bundles WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}

pub async fn list_deployments(
    pool: &PgPool,
    bundle_name: Option<&str>,
    limit: i64,
) -> Result<Vec<DeploymentRow>, sqlx::Error> {
    sqlx::query_as::<_, DeploymentRow>(
        "SELECT id, bundle_id, bundle_name, bundle_version, status, deployed_by, pr_number,
                pr_url, commit_sha, policy_count, error_count, errors, deployed_at,
                previous_deployment_id, tenant_id
         FROM policy_as_code.deployments
         WHERE ($1::text IS NULL OR bundle_name = $1)
         ORDER BY deployed_at DESC, id DESC
         LIMIT $2",
    )
    .bind(bundle_name)
    .bind(limit)
    .fetch_all(pool)
    .await
}
