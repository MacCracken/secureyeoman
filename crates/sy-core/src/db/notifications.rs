//! Notification storage — in-app notifications via PostgreSQL.

use serde::Serialize;
use sqlx::PgPool;

/// A notification, serialized as the TS `Notification`.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct NotificationRow {
    pub id: String,
    pub r#type: String,
    pub title: String,
    pub body: String,
    pub level: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<serde_json::Value>,
    pub read_at: Option<i64>,
    pub created_at: i64,
}

/// Notifications, newest first, and how many match in all.
pub async fn list_notifications(
    pool: &PgPool,
    unread_only: bool,
    limit: i64,
    offset: i64,
) -> Result<(Vec<NotificationRow>, i64), sqlx::Error> {
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM public.notifications WHERE NOT $1 OR read_at IS NULL",
    )
    .bind(unread_only)
    .fetch_one(pool)
    .await?;
    let rows = sqlx::query_as::<_, NotificationRow>(
        "SELECT * FROM public.notifications WHERE NOT $1 OR read_at IS NULL
         ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3",
    )
    .bind(unread_only)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

pub async fn get_notification(
    pool: &PgPool,
    id: &str,
) -> Result<Option<NotificationRow>, sqlx::Error> {
    sqlx::query_as::<_, NotificationRow>("SELECT * FROM public.notifications WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

pub async fn count_unread(pool: &PgPool) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar("SELECT COUNT(*) FROM public.notifications WHERE read_at IS NULL")
        .fetch_one(pool)
        .await
}

pub async fn mark_read(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query(
        "UPDATE public.notifications SET read_at = $1 WHERE id = $2 AND read_at IS NULL",
    )
    .bind(now_ms())
    .bind(id)
    .execute(pool)
    .await?;
    Ok(result.rows_affected() > 0)
}

pub async fn mark_all_read(pool: &PgPool) -> Result<u64, sqlx::Error> {
    let result = sqlx::query("UPDATE public.notifications SET read_at = $1 WHERE read_at IS NULL")
        .bind(now_ms())
        .execute(pool)
        .await?;
    Ok(result.rows_affected())
}

pub async fn delete_notification(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM public.notifications WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}
