//! Proactive automation storage — triggers and the suggestions they queued
//! (TS `ProactiveStorage`), and the heartbeat log.
use chrono::{DateTime, Utc};
use serde::Serialize;
use sqlx::PgPool;

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct HeartbeatLogRow {
    pub id: String,
    pub check_name: String,
    pub personality_id: Option<String>,
    /// Unix ms.
    pub ran_at: i64,
    pub status: String,
    pub message: String,
    pub duration_ms: i32,
    pub error_detail: Option<String>,
}

/// Heartbeat results, newest first, and how many match.
pub async fn list_heartbeat_logs(
    pool: &PgPool,
    check_name: Option<&str>,
    status: Option<&str>,
    limit: i64,
    offset: i64,
) -> Result<(Vec<HeartbeatLogRow>, i64), sqlx::Error> {
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM proactive.heartbeat_log
         WHERE ($1::text IS NULL OR check_name = $1) AND ($2::text IS NULL OR status = $2)",
    )
    .bind(check_name)
    .bind(status)
    .fetch_one(pool)
    .await?;
    let rows = sqlx::query_as::<_, HeartbeatLogRow>(
        "SELECT id, check_name, personality_id, ran_at, status, message, duration_ms, error_detail
         FROM proactive.heartbeat_log
         WHERE ($1::text IS NULL OR check_name = $1) AND ($2::text IS NULL OR status = $2)
         ORDER BY ran_at DESC, id DESC LIMIT $3 OFFSET $4",
    )
    .bind(check_name)
    .bind(status)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ProactiveTriggerRow {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub enabled: bool,
    pub r#type: String,
    pub condition: serde_json::Value,
    pub action: serde_json::Value,
    pub approval_mode: String,
    pub cooldown_ms: i32,
    pub limit_per_day: i32,
    pub builtin: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_fired_at: Option<i64>,
    pub fire_count: i32,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// The columns of `ProactiveTriggerRow`. A webhook's secret and headers can
/// be credentials, so they stay in the database.
macro_rules! trigger_columns {
    () => {
        "id, name, description, enabled, type, condition - 'secret' AS condition,
         action - 'headers' AS action, approval_mode, cooldown_ms, limit_per_day, builtin,
         (EXTRACT(EPOCH FROM last_fired_at) * 1000)::bigint AS last_fired_at,
         fire_count, created_at, updated_at"
    };
}

#[derive(Debug, Default)]
pub struct TriggerFilter<'a> {
    pub r#type: Option<&'a str>,
    pub enabled: Option<bool>,
    pub builtin: Option<bool>,
}

/// Matching triggers, oldest first, and how many match.
pub async fn list_triggers(
    pool: &PgPool,
    filter: &TriggerFilter<'_>,
    limit: i64,
    offset: i64,
) -> Result<(Vec<ProactiveTriggerRow>, i64), sqlx::Error> {
    macro_rules! matching {
        () => {
            " FROM proactive.triggers WHERE ($1::text IS NULL OR type = $1)
              AND ($2::boolean IS NULL OR enabled = $2) AND ($3::boolean IS NULL OR builtin = $3)"
        };
    }
    let total: i64 = sqlx::query_scalar(concat!("SELECT COUNT(*)", matching!()))
        .bind(filter.r#type)
        .bind(filter.enabled)
        .bind(filter.builtin)
        .fetch_one(pool)
        .await?;
    let rows = sqlx::query_as::<_, ProactiveTriggerRow>(concat!(
        "SELECT ",
        trigger_columns!(),
        matching!(),
        " ORDER BY created_at ASC, id ASC LIMIT $4 OFFSET $5"
    ))
    .bind(filter.r#type)
    .bind(filter.enabled)
    .bind(filter.builtin)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

pub async fn get_trigger(
    pool: &PgPool,
    id: &str,
) -> Result<Option<ProactiveTriggerRow>, sqlx::Error> {
    sqlx::query_as::<_, ProactiveTriggerRow>(concat!(
        "SELECT ",
        trigger_columns!(),
        " FROM proactive.triggers WHERE id = $1"
    ))
    .bind(id)
    .fetch_optional(pool)
    .await
}

pub async fn disable_trigger(
    pool: &PgPool,
    id: &str,
) -> Result<Option<ProactiveTriggerRow>, sqlx::Error> {
    sqlx::query_as::<_, ProactiveTriggerRow>(concat!(
        "UPDATE proactive.triggers SET enabled = false, updated_at = now()
         WHERE id = $1 RETURNING ",
        trigger_columns!()
    ))
    .bind(id)
    .fetch_optional(pool)
    .await
}

/// Delete a trigger; its suggestions go with it (FK cascade).
pub async fn delete_trigger(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM proactive.triggers WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}

/// (type, triggers of that type, how many of them are enabled)
pub async fn count_triggers(pool: &PgPool) -> Result<Vec<(String, i64, i64)>, sqlx::Error> {
    sqlx::query_as(
        "SELECT type, COUNT(*), COUNT(*) FILTER (WHERE enabled)
         FROM proactive.triggers GROUP BY type",
    )
    .fetch_all(pool)
    .await
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ProactiveSuggestionRow {
    pub id: String,
    pub trigger_id: String,
    pub trigger_name: String,
    pub action: serde_json::Value,
    pub context: serde_json::Value,
    pub confidence: f32,
    pub suggested_at: DateTime<Utc>,
    pub status: String,
    pub expires_at: DateTime<Utc>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approved_at: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub executed_at: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dismissed_at: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<serde_json::Value>,
}

/// Matching suggestions, newest first, and how many match.
pub async fn list_suggestions(
    pool: &PgPool,
    status: Option<&str>,
    trigger_id: Option<&str>,
    limit: i64,
    offset: i64,
) -> Result<(Vec<ProactiveSuggestionRow>, i64), sqlx::Error> {
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM proactive.suggestions
         WHERE ($1::text IS NULL OR status = $1) AND ($2::text IS NULL OR trigger_id = $2)",
    )
    .bind(status)
    .bind(trigger_id)
    .fetch_one(pool)
    .await?;
    let rows = sqlx::query_as::<_, ProactiveSuggestionRow>(
        "SELECT id, trigger_id, trigger_name, action - 'headers' AS action, context, confidence,
                suggested_at, status, expires_at, approved_at, executed_at, dismissed_at, result
         FROM proactive.suggestions
         WHERE ($1::text IS NULL OR status = $1) AND ($2::text IS NULL OR trigger_id = $2)
         ORDER BY suggested_at DESC, id DESC LIMIT $3 OFFSET $4",
    )
    .bind(status)
    .bind(trigger_id)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

/// Dismiss a suggestion that is still pending.
pub async fn dismiss_suggestion(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query(
        "UPDATE proactive.suggestions SET status = 'dismissed', dismissed_at = now()
         WHERE id = $1 AND status = 'pending'",
    )
    .bind(id)
    .execute(pool)
    .await?;
    Ok(result.rows_affected() > 0)
}

/// Delete the pending suggestions whose time has passed; how many there were.
pub async fn delete_expired_suggestions(pool: &PgPool) -> Result<u64, sqlx::Error> {
    let result = sqlx::query(
        "DELETE FROM proactive.suggestions WHERE status = 'pending' AND expires_at < now()",
    )
    .execute(pool)
    .await?;
    Ok(result.rows_affected())
}
