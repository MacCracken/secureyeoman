//! Group chat storage — the channels and messages of every integration, read
//! from `integration.messages` (as the TS `GroupChatStorage` did). A channel
//! is a chat that has at least one message.

use serde::Serialize;
use sqlx::PgPool;

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct GroupChatChannelRow {
    pub integration_id: String,
    pub chat_id: String,
    pub platform: String,
    pub integration_name: String,
    pub last_message_at: i64,
    pub last_message_text: String,
    pub message_count: i64,
    /// Inbound messages, as the TS gateway counted them.
    pub unreplied_count: i64,
    pub personality_id: Option<String>,
    pub personality_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct GroupChatMessageRow {
    pub id: String,
    pub integration_id: String,
    pub platform: String,
    pub direction: String,
    pub sender_id: String,
    pub sender_name: String,
    pub chat_id: String,
    pub text: String,
    pub attachments: serde_json::Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_to_message_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub platform_message_id: Option<String>,
    pub metadata: serde_json::Value,
    pub timestamp: i64,
    pub personality_id: Option<String>,
    pub personality_name: Option<String>,
}

/// Channels, most recently active first, and how many there are.
pub async fn list_channels(
    pool: &PgPool,
    platform: Option<&str>,
    integration_id: Option<&str>,
    limit: i64,
    offset: i64,
) -> Result<(Vec<GroupChatChannelRow>, i64), sqlx::Error> {
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(DISTINCT (integration_id, chat_id, platform)) FROM integration.messages
         WHERE ($1::text IS NULL OR platform = $1) AND ($2::text IS NULL OR integration_id = $2)",
    )
    .bind(platform)
    .bind(integration_id)
    .fetch_one(pool)
    .await?;
    let rows = sqlx::query_as::<_, GroupChatChannelRow>(
        "WITH channels AS (
           SELECT integration_id, chat_id, platform,
                  MAX(timestamp) AS last_message_at,
                  COUNT(*) AS message_count,
                  COUNT(*) FILTER (WHERE direction = 'inbound') AS unreplied_count
           FROM integration.messages
           WHERE ($1::text IS NULL OR platform = $1)
             AND ($2::text IS NULL OR integration_id = $2)
           GROUP BY integration_id, chat_id, platform
           ORDER BY last_message_at DESC, integration_id, chat_id LIMIT $3 OFFSET $4
         )
         SELECT c.*, i.display_name AS integration_name, latest.text AS last_message_text,
                answered.personality_id, p.name AS personality_name
         FROM channels c
         JOIN integration.integrations i ON i.id = c.integration_id
         JOIN LATERAL (
           SELECT text FROM integration.messages m
           WHERE m.integration_id = c.integration_id AND m.chat_id = c.chat_id
           ORDER BY m.timestamp DESC, m.id DESC LIMIT 1
         ) latest ON true
         LEFT JOIN LATERAL (
           SELECT personality_id FROM integration.messages m
           WHERE m.integration_id = c.integration_id AND m.chat_id = c.chat_id
             AND m.personality_id IS NOT NULL
           ORDER BY m.timestamp DESC, m.id DESC LIMIT 1
         ) answered ON true
         LEFT JOIN soul.personalities p ON p.id = answered.personality_id
         ORDER BY c.last_message_at DESC, c.integration_id, c.chat_id",
    )
    .bind(platform)
    .bind(integration_id)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

pub async fn integration_exists(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM integration.integrations WHERE id = $1)")
        .bind(id)
        .fetch_one(pool)
        .await
}

/// A channel's messages, newest first — those older than `before` (Unix ms),
/// when given — and how many the channel holds.
pub async fn list_messages(
    pool: &PgPool,
    integration_id: &str,
    chat_id: &str,
    before: Option<i64>,
    limit: i64,
    offset: i64,
) -> Result<(Vec<GroupChatMessageRow>, i64), sqlx::Error> {
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM integration.messages WHERE integration_id = $1 AND chat_id = $2",
    )
    .bind(integration_id)
    .bind(chat_id)
    .fetch_one(pool)
    .await?;
    let rows = sqlx::query_as::<_, GroupChatMessageRow>(
        "SELECT m.*, p.name AS personality_name
         FROM integration.messages m LEFT JOIN soul.personalities p ON p.id = m.personality_id
         WHERE m.integration_id = $1 AND m.chat_id = $2
           AND ($3::bigint IS NULL OR m.timestamp < $3)
         ORDER BY m.timestamp DESC, m.id DESC LIMIT $4 OFFSET $5",
    )
    .bind(integration_id)
    .bind(chat_id)
    .bind(before)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}
