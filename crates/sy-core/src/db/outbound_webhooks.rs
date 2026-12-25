//! Outbound webhook storage — `public.outbound_webhooks`, as the TS
//! `OutboundWebhookStorage` kept it.

use serde::{Deserialize, Serialize};
use sqlx::PgPool;

/// What a webhook can subscribe to.
pub const EVENTS: &[&str] = &[
    "message.inbound",
    "message.outbound",
    "integration.started",
    "integration.stopped",
    "integration.error",
];

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct OutboundWebhookRow {
    pub id: String,
    pub name: String,
    pub url: String,
    /// The HMAC signing secret is never returned; responses carry
    /// `hasSecret` instead.
    #[serde(
        rename(serialize = "hasSecret"),
        serialize_with = "crate::privacy::redact::serialize_is_set"
    )]
    pub secret: Option<String>,
    pub events: serde_json::Value,
    pub enabled: bool,
    pub last_fired_at: Option<i64>,
    pub last_status_code: Option<i32>,
    pub consecutive_failures: i32,
    pub created_at: i64,
    pub updated_at: i64,
}

/// The fields to set; on an update, one that is absent stays as it is.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WebhookFields {
    pub name: Option<String>,
    pub url: Option<String>,
    #[serde(deserialize_with = "super::explicit_null")]
    pub secret: Option<Option<String>>,
    pub events: Option<Vec<String>>,
    pub enabled: Option<bool>,
}

/// Every webhook, or those that are enabled or not, oldest first.
pub async fn list_webhooks(
    pool: &PgPool,
    enabled: Option<bool>,
) -> Result<Vec<OutboundWebhookRow>, sqlx::Error> {
    sqlx::query_as::<_, OutboundWebhookRow>(
        "SELECT * FROM public.outbound_webhooks WHERE $1::boolean IS NULL OR enabled = $1
         ORDER BY created_at, id",
    )
    .bind(enabled)
    .fetch_all(pool)
    .await
}

pub async fn get_webhook(
    pool: &PgPool,
    id: &str,
) -> Result<Option<OutboundWebhookRow>, sqlx::Error> {
    sqlx::query_as::<_, OutboundWebhookRow>("SELECT * FROM public.outbound_webhooks WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

/// Create a webhook. `name` and `url` must be set (NOT NULL columns).
pub async fn create_webhook(
    pool: &PgPool,
    webhook: &WebhookFields,
) -> Result<OutboundWebhookRow, sqlx::Error> {
    sqlx::query_as::<_, OutboundWebhookRow>(
        "INSERT INTO public.outbound_webhooks
            (id, name, url, secret, events, enabled, created_at, updated_at)
         VALUES ($1, $2, $3, $4, COALESCE($5, '[]'::jsonb), COALESCE($6, true), $7, $7)
         RETURNING *",
    )
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(webhook.name.as_deref())
    .bind(webhook.url.as_deref())
    .bind(webhook.secret.clone().flatten())
    .bind(webhook.events.as_ref().map(sqlx::types::Json))
    .bind(webhook.enabled)
    .bind(chrono::Utc::now().timestamp_millis())
    .fetch_one(pool)
    .await
}

/// Apply `changes`; `None` when there is no such webhook.
pub async fn update_webhook(
    pool: &PgPool,
    id: &str,
    changes: &WebhookFields,
) -> Result<Option<OutboundWebhookRow>, sqlx::Error> {
    sqlx::query_as::<_, OutboundWebhookRow>(
        "UPDATE public.outbound_webhooks SET
            name = COALESCE($2, name),
            url = COALESCE($3, url),
            secret = CASE WHEN $4 THEN $5 ELSE secret END,
            events = COALESCE($6, events),
            enabled = COALESCE($7, enabled),
            updated_at = $8
         WHERE id = $1 RETURNING *",
    )
    .bind(id)
    .bind(changes.name.as_deref())
    .bind(changes.url.as_deref())
    .bind(changes.secret.is_some())
    .bind(changes.secret.clone().flatten())
    .bind(changes.events.as_ref().map(sqlx::types::Json))
    .bind(changes.enabled)
    .bind(chrono::Utc::now().timestamp_millis())
    .fetch_optional(pool)
    .await
}

pub async fn delete_webhook(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM public.outbound_webhooks WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}
