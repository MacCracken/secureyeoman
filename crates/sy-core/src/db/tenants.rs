//! Tenant storage (`auth.tenants`).

use serde::Serialize;
use serde_json::{Map, Value};
use sqlx::PgPool;

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct TenantRow {
    pub id: String,
    pub name: String,
    pub slug: String,
    pub plan: String,
    pub metadata: Value,
    pub created_at: i64,
    pub updated_at: i64,
}

/// One page of tenants, oldest first, and how many there are.
pub async fn list_tenants(
    pool: &PgPool,
    limit: i64,
    offset: i64,
) -> Result<(Vec<TenantRow>, i64), sqlx::Error> {
    let rows = sqlx::query_as::<_, TenantRow>(
        "SELECT id, name, slug, plan, metadata, created_at, updated_at
         FROM auth.tenants ORDER BY created_at ASC, id ASC LIMIT $1 OFFSET $2",
    )
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    let total = sqlx::query_scalar("SELECT COUNT(*) FROM auth.tenants")
        .fetch_one(pool)
        .await?;
    Ok((rows, total))
}

pub async fn get_tenant(pool: &PgPool, id: &str) -> Result<Option<TenantRow>, sqlx::Error> {
    sqlx::query_as::<_, TenantRow>(
        "SELECT id, name, slug, plan, metadata, created_at, updated_at
         FROM auth.tenants WHERE id = $1",
    )
    .bind(id)
    .fetch_optional(pool)
    .await
}

/// Fails with a unique violation when the slug is taken.
pub async fn create_tenant(
    pool: &PgPool,
    name: &str,
    slug: &str,
    plan: &str,
) -> Result<TenantRow, sqlx::Error> {
    sqlx::query_as::<_, TenantRow>(
        "INSERT INTO auth.tenants (id, name, slug, plan, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $5)
         RETURNING id, name, slug, plan, metadata, created_at, updated_at",
    )
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(name)
    .bind(slug)
    .bind(plan)
    .bind(chrono::Utc::now().timestamp_millis())
    .fetch_one(pool)
    .await
}

/// Change what is given; the slug is fixed.
pub async fn update_tenant(
    pool: &PgPool,
    id: &str,
    name: Option<&str>,
    plan: Option<&str>,
    metadata: Option<&Map<String, Value>>,
) -> Result<Option<TenantRow>, sqlx::Error> {
    sqlx::query_as::<_, TenantRow>(
        "UPDATE auth.tenants
         SET name = COALESCE($2, name), plan = COALESCE($3, plan),
             metadata = COALESCE($4, metadata), updated_at = $5
         WHERE id = $1
         RETURNING id, name, slug, plan, metadata, created_at, updated_at",
    )
    .bind(id)
    .bind(name)
    .bind(plan)
    .bind(metadata.map(sqlx::types::Json))
    .bind(chrono::Utc::now().timestamp_millis())
    .fetch_optional(pool)
    .await
}

pub async fn delete_tenant(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM auth.tenants WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}
