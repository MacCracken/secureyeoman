//! Routing rules storage — `public.routing_rules`, as the TS
//! `RoutingRulesStorage` kept it.

use serde::{Deserialize, Serialize};
use sqlx::PgPool;
use sqlx::types::Json;

/// A rule, serialized as the TS `RoutingRule`. An empty list or a null
/// pattern matches everything.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct RoutingRuleRow {
    pub id: String,
    pub name: String,
    pub description: String,
    pub enabled: bool,
    pub priority: i32,
    pub trigger_platforms: Json<Vec<String>>,
    pub trigger_integration_ids: Json<Vec<String>>,
    pub trigger_chat_id_pattern: Option<String>,
    pub trigger_sender_id_pattern: Option<String>,
    pub trigger_keyword_pattern: Option<String>,
    pub trigger_direction: String,
    pub action_type: String,
    pub action_target_integration_id: Option<String>,
    pub action_target_chat_id: Option<String>,
    pub action_personality_id: Option<String>,
    pub action_webhook_url: Option<String>,
    pub action_message_template: Option<String>,
    pub match_count: i32,
    pub last_matched_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Rules in evaluation order (priority, then age) and the total.
pub async fn list_rules(
    pool: &PgPool,
    enabled: Option<bool>,
    limit: i64,
    offset: i64,
) -> Result<(Vec<RoutingRuleRow>, i64), sqlx::Error> {
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM public.routing_rules WHERE $1::boolean IS NULL OR enabled = $1",
    )
    .bind(enabled)
    .fetch_one(pool)
    .await?;
    let rows = sqlx::query_as::<_, RoutingRuleRow>(
        "SELECT * FROM public.routing_rules WHERE $1::boolean IS NULL OR enabled = $1
         ORDER BY priority ASC, created_at ASC, id ASC LIMIT $2 OFFSET $3",
    )
    .bind(enabled)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

pub async fn get_rule(pool: &PgPool, id: &str) -> Result<Option<RoutingRuleRow>, sqlx::Error> {
    sqlx::query_as::<_, RoutingRuleRow>("SELECT * FROM public.routing_rules WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

/// The fields a client may write. On create, absent fields take the column
/// defaults; on update they keep their value, and an explicit `null` clears a
/// pattern or an action target.
#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RulePatch {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub priority: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trigger_platforms: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trigger_integration_ids: Option<Vec<String>>,
    #[serde(
        deserialize_with = "super::explicit_null",
        skip_serializing_if = "Option::is_none"
    )]
    pub trigger_chat_id_pattern: Option<Option<String>>,
    #[serde(
        deserialize_with = "super::explicit_null",
        skip_serializing_if = "Option::is_none"
    )]
    pub trigger_sender_id_pattern: Option<Option<String>>,
    #[serde(
        deserialize_with = "super::explicit_null",
        skip_serializing_if = "Option::is_none"
    )]
    pub trigger_keyword_pattern: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trigger_direction: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action_type: Option<String>,
    #[serde(
        deserialize_with = "super::explicit_null",
        skip_serializing_if = "Option::is_none"
    )]
    pub action_target_integration_id: Option<Option<String>>,
    #[serde(
        deserialize_with = "super::explicit_null",
        skip_serializing_if = "Option::is_none"
    )]
    pub action_target_chat_id: Option<Option<String>>,
    #[serde(
        deserialize_with = "super::explicit_null",
        skip_serializing_if = "Option::is_none"
    )]
    pub action_personality_id: Option<Option<String>>,
    #[serde(
        deserialize_with = "super::explicit_null",
        skip_serializing_if = "Option::is_none"
    )]
    pub action_webhook_url: Option<Option<String>>,
    #[serde(
        deserialize_with = "super::explicit_null",
        skip_serializing_if = "Option::is_none"
    )]
    pub action_message_template: Option<Option<String>>,
}

/// Create a rule. `name` and `action_type` must be set (NOT NULL columns).
pub async fn create_rule(
    pool: &PgPool,
    id: &str,
    rule: &RulePatch,
) -> Result<RoutingRuleRow, sqlx::Error> {
    sqlx::query_as::<_, RoutingRuleRow>(
        "INSERT INTO public.routing_rules
           (id, name, description, enabled, priority,
            trigger_platforms, trigger_integration_ids,
            trigger_chat_id_pattern, trigger_sender_id_pattern, trigger_keyword_pattern,
            trigger_direction, action_type,
            action_target_integration_id, action_target_chat_id, action_personality_id,
            action_webhook_url, action_message_template, created_at, updated_at)
         VALUES ($1, $2::jsonb->>'name', COALESCE($2->>'description', ''),
            COALESCE(($2->>'enabled')::boolean, true), COALESCE(($2->>'priority')::int, 100),
            COALESCE($2->'triggerPlatforms', '[]'), COALESCE($2->'triggerIntegrationIds', '[]'),
            $2->>'triggerChatIdPattern', $2->>'triggerSenderIdPattern', $2->>'triggerKeywordPattern',
            COALESCE($2->>'triggerDirection', 'inbound'), $2->>'actionType',
            $2->>'actionTargetIntegrationId', $2->>'actionTargetChatId', $2->>'actionPersonalityId',
            $2->>'actionWebhookUrl', $2->>'actionMessageTemplate', $3, $3)
         RETURNING *",
    )
    .bind(id)
    .bind(Json(rule))
    .bind(now_ms())
    .fetch_one(pool)
    .await
}

/// Apply `patch`; `None` when there is no such rule.
pub async fn update_rule(
    pool: &PgPool,
    id: &str,
    patch: &RulePatch,
) -> Result<Option<RoutingRuleRow>, sqlx::Error> {
    sqlx::query_as::<_, RoutingRuleRow>(
        "UPDATE public.routing_rules SET
           name = COALESCE($2::jsonb->>'name', name),
           description = COALESCE($2->>'description', description),
           enabled = COALESCE(($2->>'enabled')::boolean, enabled),
           priority = COALESCE(($2->>'priority')::int, priority),
           trigger_platforms = COALESCE($2->'triggerPlatforms', trigger_platforms),
           trigger_integration_ids = COALESCE($2->'triggerIntegrationIds', trigger_integration_ids),
           trigger_chat_id_pattern = CASE WHEN $2 ? 'triggerChatIdPattern'
             THEN $2->>'triggerChatIdPattern' ELSE trigger_chat_id_pattern END,
           trigger_sender_id_pattern = CASE WHEN $2 ? 'triggerSenderIdPattern'
             THEN $2->>'triggerSenderIdPattern' ELSE trigger_sender_id_pattern END,
           trigger_keyword_pattern = CASE WHEN $2 ? 'triggerKeywordPattern'
             THEN $2->>'triggerKeywordPattern' ELSE trigger_keyword_pattern END,
           trigger_direction = COALESCE($2->>'triggerDirection', trigger_direction),
           action_type = COALESCE($2->>'actionType', action_type),
           action_target_integration_id = CASE WHEN $2 ? 'actionTargetIntegrationId'
             THEN $2->>'actionTargetIntegrationId' ELSE action_target_integration_id END,
           action_target_chat_id = CASE WHEN $2 ? 'actionTargetChatId'
             THEN $2->>'actionTargetChatId' ELSE action_target_chat_id END,
           action_personality_id = CASE WHEN $2 ? 'actionPersonalityId'
             THEN $2->>'actionPersonalityId' ELSE action_personality_id END,
           action_webhook_url = CASE WHEN $2 ? 'actionWebhookUrl'
             THEN $2->>'actionWebhookUrl' ELSE action_webhook_url END,
           action_message_template = CASE WHEN $2 ? 'actionMessageTemplate'
             THEN $2->>'actionMessageTemplate' ELSE action_message_template END,
           updated_at = $3
         WHERE id = $1
         RETURNING *",
    )
    .bind(id)
    .bind(Json(patch))
    .bind(now_ms())
    .fetch_optional(pool)
    .await
}

pub async fn delete_rule(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM public.routing_rules WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}
