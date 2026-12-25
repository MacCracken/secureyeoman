//! Webhook transform storage — `public.webhook_transform_rules`: how inbound
//! webhook payloads are reshaped, as the TS `WebhookTransformStorage` kept it.

use serde::{Deserialize, Serialize};
use sqlx::PgPool;
use sqlx::types::Json;

/// One field to take out of a payload.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ExtractRule {
    /// The message field to fill, e.g. `text` or `senderId`.
    pub field: String,
    /// Where it is, e.g. `$.pull_request.title`.
    pub path: String,
    /// What to use when there is nothing there.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default: Option<String>,
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct WebhookTransformRow {
    pub id: String,
    /// `None`: the rule applies to every webhook integration.
    pub integration_id: Option<String>,
    pub name: String,
    pub match_event: Option<String>,
    /// Lower goes first.
    pub priority: i32,
    pub enabled: bool,
    pub extract_rules: serde_json::Value,
    pub template: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// The fields to set; on an update, one that is absent stays as it is, and
/// `integrationId` cannot change.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TransformFields {
    pub integration_id: Option<String>,
    pub name: Option<String>,
    #[serde(deserialize_with = "super::explicit_null")]
    pub match_event: Option<Option<String>>,
    pub priority: Option<i32>,
    pub enabled: Option<bool>,
    pub extract_rules: Option<Vec<ExtractRule>>,
    #[serde(deserialize_with = "super::explicit_null")]
    pub template: Option<Option<String>>,
}

/// The rules in the order they are applied: every one, or those that apply to
/// `integration_id`, the global ones included.
pub async fn list_transforms(
    pool: &PgPool,
    integration_id: Option<&str>,
    enabled: Option<bool>,
) -> Result<Vec<WebhookTransformRow>, sqlx::Error> {
    sqlx::query_as::<_, WebhookTransformRow>(
        "SELECT * FROM public.webhook_transform_rules
         WHERE ($1::text IS NULL OR integration_id = $1 OR integration_id IS NULL)
           AND ($2::boolean IS NULL OR enabled = $2)
         ORDER BY priority, created_at, id",
    )
    .bind(integration_id)
    .bind(enabled)
    .fetch_all(pool)
    .await
}

pub async fn get_transform(
    pool: &PgPool,
    id: &str,
) -> Result<Option<WebhookTransformRow>, sqlx::Error> {
    sqlx::query_as::<_, WebhookTransformRow>(
        "SELECT * FROM public.webhook_transform_rules WHERE id = $1",
    )
    .bind(id)
    .fetch_optional(pool)
    .await
}

/// Create a rule. `name` must be set (a NOT NULL column).
pub async fn create_transform(
    pool: &PgPool,
    rule: &TransformFields,
) -> Result<WebhookTransformRow, sqlx::Error> {
    sqlx::query_as::<_, WebhookTransformRow>(
        "INSERT INTO public.webhook_transform_rules (id, integration_id, name, match_event,
            priority, enabled, extract_rules, template, created_at, updated_at)
         VALUES ($1, $2, $3, $4, COALESCE($5, 100), COALESCE($6, true),
            COALESCE($7, '[]'::jsonb), $8, $9, $9)
         RETURNING *",
    )
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(rule.integration_id.as_deref())
    .bind(rule.name.as_deref())
    .bind(rule.match_event.clone().flatten())
    .bind(rule.priority)
    .bind(rule.enabled)
    .bind(rule.extract_rules.as_ref().map(Json))
    .bind(rule.template.clone().flatten())
    .bind(chrono::Utc::now().timestamp_millis())
    .fetch_one(pool)
    .await
}

/// Apply `changes`; `None` when there is no such rule.
pub async fn update_transform(
    pool: &PgPool,
    id: &str,
    changes: &TransformFields,
) -> Result<Option<WebhookTransformRow>, sqlx::Error> {
    sqlx::query_as::<_, WebhookTransformRow>(
        "UPDATE public.webhook_transform_rules SET
            name = COALESCE($2, name),
            match_event = CASE WHEN $3 THEN $4 ELSE match_event END,
            priority = COALESCE($5, priority),
            enabled = COALESCE($6, enabled),
            extract_rules = COALESCE($7, extract_rules),
            template = CASE WHEN $8 THEN $9 ELSE template END,
            updated_at = $10
         WHERE id = $1 RETURNING *",
    )
    .bind(id)
    .bind(changes.name.as_deref())
    .bind(changes.match_event.is_some())
    .bind(changes.match_event.clone().flatten())
    .bind(changes.priority)
    .bind(changes.enabled)
    .bind(changes.extract_rules.as_ref().map(Json))
    .bind(changes.template.is_some())
    .bind(changes.template.clone().flatten())
    .bind(chrono::Utc::now().timestamp_millis())
    .fetch_optional(pool)
    .await
}

pub async fn delete_transform(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM public.webhook_transform_rules WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}
