//! Multimodal storage — the job log in `multimodal.jobs`.

use chrono::{DateTime, Utc};
use serde::Serialize;
use serde_json::Value;
use sqlx::PgPool;

#[derive(Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct JobRow {
    pub id: String,
    #[serde(rename = "type")]
    #[sqlx(rename = "type")]
    pub kind: String,
    pub status: String,
    pub input: Value,
    pub output: Option<Value>,
    pub error: Option<String>,
    pub duration_ms: Option<i32>,
    pub source_platform: Option<String>,
    pub source_message_id: Option<String>,
    pub created_at: DateTime<Utc>,
    pub completed_at: Option<DateTime<Utc>>,
}

/// Newest-first jobs, optionally of one type and status, and the total.
pub async fn list_jobs(
    pool: &PgPool,
    kind: Option<&str>,
    status: Option<&str>,
    limit: i64,
    offset: i64,
) -> Result<(Vec<JobRow>, i64), sqlx::Error> {
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM multimodal.jobs
         WHERE ($1::text IS NULL OR type = $1) AND ($2::text IS NULL OR status = $2)",
    )
    .bind(kind)
    .bind(status)
    .fetch_one(pool)
    .await?;
    let rows = sqlx::query_as::<_, JobRow>(
        "SELECT id, type, status, input, output, error, duration_ms, source_platform,
                source_message_id, created_at, completed_at
         FROM multimodal.jobs
         WHERE ($1::text IS NULL OR type = $1) AND ($2::text IS NULL OR status = $2)
         ORDER BY created_at DESC, id DESC
         LIMIT $3 OFFSET $4",
    )
    .bind(kind)
    .bind(status)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}
