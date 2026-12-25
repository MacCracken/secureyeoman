//! Integration storage — connected services via PostgreSQL.

use serde::{Deserialize, Serialize};
use sqlx::PgPool;

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct IntegrationRow {
    pub id: String,
    pub platform: String,
    pub display_name: String,
    pub enabled: bool,
    pub status: String,
    /// Holds the integration's credentials, so responses mask them (TS
    /// `maskIntegration`); viewers read integrations.
    #[serde(serialize_with = "crate::privacy::redact::serialize_redacted")]
    pub config: serde_json::Value,
    pub connected_at: Option<i64>,
    pub last_message_at: Option<i64>,
    pub message_count: i32,
    pub error_message: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// The integrations, optionally only those of a platform or with a state.
pub async fn list_integrations(
    pool: &PgPool,
    platform: Option<&str>,
    enabled: Option<bool>,
) -> Result<Vec<IntegrationRow>, sqlx::Error> {
    sqlx::query_as::<_, IntegrationRow>(
        "SELECT * FROM integration.integrations
         WHERE ($1::text IS NULL OR platform = $1) AND ($2::boolean IS NULL OR enabled = $2)
         ORDER BY display_name ASC",
    )
    .bind(platform)
    .bind(enabled)
    .fetch_all(pool)
    .await
}

pub async fn get_integration(
    pool: &PgPool,
    id: &str,
) -> Result<Option<IntegrationRow>, sqlx::Error> {
    sqlx::query_as::<_, IntegrationRow>("SELECT * FROM integration.integrations WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

/// Set the enabled flag, and the status when one is given.
pub async fn update_integration_status(
    pool: &PgPool,
    id: &str,
    enabled: bool,
    status: Option<&str>,
) -> Result<bool, sqlx::Error> {
    let result = sqlx::query(
        "UPDATE integration.integrations
         SET enabled = $2, status = COALESCE($3, status), updated_at = $4 WHERE id = $1",
    )
    .bind(id)
    .bind(enabled)
    .bind(status)
    .bind(now_ms())
    .execute(pool)
    .await?;
    Ok(result.rows_affected() > 0)
}

/// Record what connecting (or disconnecting) an integration came to.
pub async fn set_connection(
    pool: &PgPool,
    id: &str,
    enabled: bool,
    status: &str,
    error: Option<&str>,
) -> Result<bool, sqlx::Error> {
    let result = sqlx::query(
        "UPDATE integration.integrations
         SET enabled = $2, status = $3, error_message = $4, updated_at = $5,
             connected_at = CASE WHEN $3 = 'connected' THEN $5 ELSE connected_at END
         WHERE id = $1",
    )
    .bind(id)
    .bind(enabled)
    .bind(status)
    .bind(error)
    .bind(now_ms())
    .execute(pool)
    .await?;
    Ok(result.rows_affected() > 0)
}

pub async fn create_integration(
    pool: &PgPool,
    id: &str,
    platform: &str,
    display_name: &str,
    enabled: bool,
    config: &serde_json::Value,
) -> Result<IntegrationRow, sqlx::Error> {
    sqlx::query_as::<_, IntegrationRow>(
        "INSERT INTO integration.integrations
             (id, platform, display_name, enabled, config, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $6) RETURNING *",
    )
    .bind(id)
    .bind(platform)
    .bind(display_name)
    .bind(enabled)
    .bind(config)
    .bind(now_ms())
    .fetch_one(pool)
    .await
}

/// Change the fields that are given. For a disabled integration, or one with a
/// new configuration, what the last connection came to no longer holds.
pub async fn update_integration(
    pool: &PgPool,
    id: &str,
    display_name: Option<&str>,
    enabled: Option<bool>,
    config: Option<&serde_json::Value>,
) -> Result<Option<IntegrationRow>, sqlx::Error> {
    sqlx::query_as::<_, IntegrationRow>(
        "UPDATE integration.integrations
         SET display_name = COALESCE($2, display_name),
             enabled = COALESCE($3, enabled),
             config = COALESCE($4::jsonb, config),
             status = CASE
                 WHEN COALESCE($3, enabled) AND COALESCE($4::jsonb, config) = config THEN status
                 ELSE 'disconnected'
             END,
             error_message = CASE
                 WHEN COALESCE($3, enabled) AND COALESCE($4::jsonb, config) = config
                 THEN error_message
             END,
             updated_at = $5
         WHERE id = $1 RETURNING *",
    )
    .bind(id)
    .bind(display_name)
    .bind(enabled)
    .bind(config)
    .bind(now_ms())
    .fetch_optional(pool)
    .await
}

/// The enabled integrations of a platform, oldest first.
pub async fn list_enabled_by_platform(
    pool: &PgPool,
    platform: &str,
) -> Result<Vec<IntegrationRow>, sqlx::Error> {
    sqlx::query_as::<_, IntegrationRow>(
        "SELECT * FROM integration.integrations
         WHERE platform = $1 AND enabled = true ORDER BY created_at, id",
    )
    .bind(platform)
    .fetch_all(pool)
    .await
}

pub async fn delete_integration(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM integration.integrations WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

/// Put a message that was sent on record, for the group chat view and the
/// integration's count. Nothing is kept for an account that is not stored but
/// comes from the environment.
pub async fn record_sent(
    pool: &PgPool,
    integration_id: &str,
    chat_id: &str,
    text: &str,
    metadata: &serde_json::Value,
    platform_message_id: &str,
) -> Result<(), sqlx::Error> {
    let now = now_ms();
    sqlx::query(
        "WITH sender AS (
             UPDATE integration.integrations
             SET message_count = message_count + 1, last_message_at = $7
             WHERE id = $2 RETURNING id, platform)
         INSERT INTO integration.messages
             (id, integration_id, platform, direction, sender_id, sender_name, chat_id, text,
              metadata, platform_message_id, timestamp)
         SELECT $1, id, platform, 'outbound', 'agent', 'SecureYeoman', $3, $4, $5, $6, $7
         FROM sender",
    )
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(integration_id)
    .bind(chat_id)
    .bind(text)
    .bind(metadata)
    .bind(platform_message_id)
    .bind(now)
    .execute(pool)
    .await?;
    Ok(())
}
