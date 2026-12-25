//! Batch inference jobs (TS `BatchInferenceManager`), as an earlier server
//! recorded them.

use chrono::{DateTime, Utc};
use serde::Serialize;
use sqlx::PgPool;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct BatchJobRow {
    pub id: Uuid,
    pub name: Option<String>,
    pub prompts: serde_json::Value,
    pub concurrency: Option<i32>,
    /// pending, running, completed, failed or cancelled.
    pub status: Option<String>,
    pub results: Option<serde_json::Value>,
    pub total_prompts: i32,
    pub completed_prompts: Option<i32>,
    pub failed_prompts: Option<i32>,
    pub created_at: Option<DateTime<Utc>>,
    pub completed_at: Option<DateTime<Utc>>,
    pub created_by: Option<String>,
}

pub async fn list_jobs(pool: &PgPool) -> Result<Vec<BatchJobRow>, sqlx::Error> {
    sqlx::query_as::<_, BatchJobRow>(
        "SELECT * FROM ai.batch_inference_jobs ORDER BY created_at DESC, id LIMIT 100",
    )
    .fetch_all(pool)
    .await
}

pub async fn get_job(pool: &PgPool, id: Uuid) -> Result<Option<BatchJobRow>, sqlx::Error> {
    sqlx::query_as::<_, BatchJobRow>("SELECT * FROM ai.batch_inference_jobs WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

/// `false` if there is no such job, or it is over.
pub async fn cancel_job(pool: &PgPool, id: Uuid) -> Result<bool, sqlx::Error> {
    let cancelled = sqlx::query(
        "UPDATE ai.batch_inference_jobs SET status = 'cancelled', completed_at = now()
         WHERE id = $1 AND status IN ('pending', 'running')",
    )
    .bind(id)
    .execute(pool)
    .await?;
    Ok(cancelled.rows_affected() > 0)
}
