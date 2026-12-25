//! Backup records (`admin.backups`).
use serde::{Deserialize, Serialize};
use sqlx::PgPool;

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct BackupRow {
    pub id: String,
    pub label: String,
    pub status: String,
    pub size_bytes: Option<i64>,
    pub file_path: Option<String>,
    pub error: Option<String>,
    pub pg_dump_version: Option<String>,
    pub created_by: Option<String>,
    pub created_at: i64,
    pub completed_at: Option<i64>,
}

/// One page of backups, newest first.
pub async fn list_backups(
    pool: &PgPool,
    limit: i64,
    offset: i64,
) -> Result<Vec<BackupRow>, sqlx::Error> {
    sqlx::query_as::<_, BackupRow>(
        "SELECT * FROM admin.backups ORDER BY created_at DESC, id LIMIT $1 OFFSET $2",
    )
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await
}

pub async fn count_backups(pool: &PgPool) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar("SELECT count(*) FROM admin.backups")
        .fetch_one(pool)
        .await
}

/// Get a backup by ID.
pub async fn get_backup(pool: &PgPool, id: &str) -> Result<Option<BackupRow>, sqlx::Error> {
    sqlx::query_as::<_, BackupRow>("SELECT * FROM admin.backups WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

/// Delete a backup by ID.
pub async fn delete_backup(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM admin.backups WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}
