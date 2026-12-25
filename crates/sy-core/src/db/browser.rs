//! Browser automation storage — `browser.sessions`, as the TS
//! `BrowserSessionStorage` kept it.

use chrono::{DateTime, Utc};
use serde::Serialize;
use sqlx::PgPool;

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct BrowserSessionRow {
    pub id: String,
    /// `active`, `closed` or `failed`.
    pub status: String,
    pub url: Option<String>,
    pub title: Option<String>,
    pub viewport_w: Option<i32>,
    pub viewport_h: Option<i32>,
    /// PNG, base64.
    pub screenshot: Option<String>,
    pub tool_name: String,
    pub duration_ms: Option<i32>,
    pub error: Option<String>,
    pub created_at: DateTime<Utc>,
    pub closed_at: Option<DateTime<Utc>>,
}

/// Matching sessions, newest first, and how many match in all.
pub async fn list_sessions(
    pool: &PgPool,
    status: Option<&str>,
    tool_name: Option<&str>,
    limit: i64,
    offset: i64,
) -> Result<(Vec<BrowserSessionRow>, i64), sqlx::Error> {
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM browser.sessions
         WHERE ($1::text IS NULL OR status = $1) AND ($2::text IS NULL OR tool_name = $2)",
    )
    .bind(status)
    .bind(tool_name)
    .fetch_one(pool)
    .await?;
    let rows = sqlx::query_as::<_, BrowserSessionRow>(
        "SELECT * FROM browser.sessions
         WHERE ($1::text IS NULL OR status = $1) AND ($2::text IS NULL OR tool_name = $2)
         ORDER BY created_at DESC, id DESC LIMIT $3 OFFSET $4",
    )
    .bind(status)
    .bind(tool_name)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

pub async fn get_session(
    pool: &PgPool,
    id: &str,
) -> Result<Option<BrowserSessionRow>, sqlx::Error> {
    sqlx::query_as::<_, BrowserSessionRow>("SELECT * FROM browser.sessions WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

/// Mark a session closed; one that already ended keeps how and when it did.
pub async fn close_session(
    pool: &PgPool,
    id: &str,
) -> Result<Option<BrowserSessionRow>, sqlx::Error> {
    sqlx::query_as::<_, BrowserSessionRow>(
        "UPDATE browser.sessions SET
            status = CASE WHEN status = 'active' THEN 'closed' ELSE status END,
            closed_at = COALESCE(closed_at, now())
         WHERE id = $1 RETURNING *",
    )
    .bind(id)
    .fetch_optional(pool)
    .await
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
pub struct SessionStats {
    pub total: i64,
    pub active: i64,
    pub closed: i64,
    pub failed: i64,
}

pub async fn session_stats(pool: &PgPool) -> Result<SessionStats, sqlx::Error> {
    sqlx::query_as::<_, SessionStats>(
        "SELECT COUNT(*) AS total,
                COUNT(*) FILTER (WHERE status = 'active') AS active,
                COUNT(*) FILTER (WHERE status = 'closed') AS closed,
                COUNT(*) FILTER (WHERE status = 'failed') AS failed
         FROM browser.sessions",
    )
    .fetch_one(pool)
    .await
}
