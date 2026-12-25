//! Chat storage — conversations and messages CRUD via PostgreSQL.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use sqlx::PgPool;

use crate::db::skills::SkillRow;

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ConversationRow {
    pub id: String,
    pub title: String,
    pub personality_id: Option<String>,
    pub message_count: i32,
    pub created_at: i64,
    pub updated_at: i64,
    pub tenant_id: String,
    pub parent_conversation_id: Option<String>,
    pub fork_message_index: Option<i32>,
    pub branch_label: Option<String>,
    pub strategy_id: Option<String>,
}

/// A stored message, on the wire as the TS `ConversationMessage`.
#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct MessageRow {
    pub id: String,
    pub conversation_id: String,
    pub role: String,
    pub content: String,
    pub model: Option<String>,
    pub provider: Option<String>,
    pub tokens_used: Option<i32>,
    #[serde(rename = "attachments")]
    pub attachments_json: serde_json::Value,
    #[serde(rename = "brainContext")]
    pub brain_context_json: Option<serde_json::Value>,
    #[serde(rename = "creationEvents")]
    pub creation_events_json: Option<serde_json::Value>,
    pub created_at: i64,
    pub thinking_content: Option<String>,
    #[serde(rename = "toolCalls")]
    pub tool_calls_json: Option<serde_json::Value>,
    pub injection_score: Option<f32>,
    #[serde(rename = "citationsMeta")]
    pub citations_json: Option<serde_json::Value>,
    pub grounding_score: Option<f32>,
}

pub async fn create_conversation(
    pool: &PgPool,
    id: &str,
    title: &str,
    personality_id: Option<&str>,
    tenant_id: &str,
) -> Result<ConversationRow, sqlx::Error> {
    let now = now_ms();
    sqlx::query_as::<_, ConversationRow>(
        "INSERT INTO chat.conversations (id, title, personality_id, created_at, updated_at, tenant_id) VALUES ($1, $2, $3, $4, $4, $5) RETURNING *",
    )
    .bind(id).bind(title).bind(personality_id).bind(now).bind(tenant_id)
    .fetch_one(pool).await
}

/// Most recently active first, and how many there are in all. `personality_id`
/// narrows to that personality's own conversations.
pub async fn list_conversations(
    pool: &PgPool,
    tenant_id: &str,
    personality_id: Option<&str>,
    limit: i64,
    offset: i64,
) -> Result<(Vec<ConversationRow>, i64), sqlx::Error> {
    let total = sqlx::query_scalar(
        "SELECT COUNT(*) FROM chat.conversations
         WHERE tenant_id = $1 AND ($2::text IS NULL OR personality_id = $2)",
    )
    .bind(tenant_id)
    .bind(personality_id)
    .fetch_one(pool)
    .await?;
    let rows = sqlx::query_as::<_, ConversationRow>(
        "SELECT * FROM chat.conversations
         WHERE tenant_id = $1 AND ($2::text IS NULL OR personality_id = $2)
         ORDER BY updated_at DESC, id DESC LIMIT $3 OFFSET $4",
    )
    .bind(tenant_id)
    .bind(personality_id)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

pub async fn get_conversation(
    pool: &PgPool,
    id: &str,
    tenant_id: &str,
) -> Result<Option<ConversationRow>, sqlx::Error> {
    sqlx::query_as::<_, ConversationRow>(
        "SELECT * FROM chat.conversations WHERE id = $1 AND tenant_id = $2",
    )
    .bind(id)
    .bind(tenant_id)
    .fetch_optional(pool)
    .await
}

pub async fn delete_conversation(
    pool: &PgPool,
    id: &str,
    tenant_id: &str,
) -> Result<bool, sqlx::Error> {
    // Its messages go with it (ON DELETE CASCADE).
    let result = sqlx::query("DELETE FROM chat.conversations WHERE id = $1 AND tenant_id = $2")
        .bind(id)
        .bind(tenant_id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}

/// Insert a chat message and count it on its conversation, which also moves to
/// the top of the list.
#[allow(clippy::too_many_arguments)]
pub async fn insert_message(
    pool: &PgPool,
    id: &str,
    conversation_id: &str,
    role: &str,
    content: &str,
    model: Option<&str>,
    provider: Option<&str>,
    tokens_used: Option<i32>,
) -> Result<MessageRow, sqlx::Error> {
    let now = now_ms();
    let mut tx = pool.begin().await?;
    let row = sqlx::query_as::<_, MessageRow>(
        "INSERT INTO chat.messages (id, conversation_id, role, content, model, provider, tokens_used, attachments_json, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, '[]'::jsonb, $8)
         RETURNING *",
    )
    .bind(id)
    .bind(conversation_id)
    .bind(role)
    .bind(content)
    .bind(model)
    .bind(provider)
    .bind(tokens_used)
    .bind(now)
    .fetch_one(&mut *tx)
    .await?;
    sqlx::query(
        "UPDATE chat.conversations SET message_count = message_count + 1, updated_at = $2
         WHERE id = $1",
    )
    .bind(conversation_id)
    .bind(now)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(row)
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

/// The newest `limit` messages, oldest first; `offset` skips that many of the
/// newest. Message ids are UUIDv7, so they order messages of one millisecond.
pub async fn list_messages(
    pool: &PgPool,
    conversation_id: &str,
    limit: i64,
    offset: i64,
) -> Result<Vec<MessageRow>, sqlx::Error> {
    sqlx::query_as::<_, MessageRow>(
        "SELECT * FROM (
           SELECT * FROM chat.messages WHERE conversation_id = $1
           ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3
         ) newest
         ORDER BY created_at, id",
    )
    .bind(conversation_id)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await
}

/// Every message of a conversation, oldest first.
pub async fn all_messages(
    pool: &PgPool,
    conversation_id: &str,
) -> Result<Vec<MessageRow>, sqlx::Error> {
    sqlx::query_as::<_, MessageRow>(
        "SELECT * FROM chat.messages WHERE conversation_id = $1 ORDER BY created_at, id",
    )
    .bind(conversation_id)
    .fetch_all(pool)
    .await
}

pub async fn count_messages(pool: &PgPool, conversation_id: &str) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar("SELECT COUNT(*) FROM chat.messages WHERE conversation_id = $1")
        .bind(conversation_id)
        .fetch_one(pool)
        .await
}

/// Update the title of a conversation. Returns the updated row or None if not found.
pub async fn update_conversation_title(
    pool: &PgPool,
    id: &str,
    tenant_id: &str,
    title: &str,
) -> Result<Option<ConversationRow>, sqlx::Error> {
    let now = now_ms();
    sqlx::query_as::<_, ConversationRow>(
        "UPDATE chat.conversations SET title = $3, updated_at = $4 WHERE id = $1 AND tenant_id = $2 RETURNING *",
    )
    .bind(id)
    .bind(tenant_id)
    .bind(title)
    .bind(now)
    .fetch_optional(pool)
    .await
}

/// Copy a conversation up to and including message `fork_message_index`
/// (zero-based) into a new one that points back at it. The caller has checked
/// that the parent has that message; `None` when it was deleted meanwhile.
pub async fn branch_conversation(
    pool: &PgPool,
    parent_id: &str,
    fork_message_index: i32,
    title: &str,
    branch_label: Option<&str>,
    tenant_id: &str,
) -> Result<Option<ConversationRow>, sqlx::Error> {
    let mut tx = pool.begin().await?;
    let source_ids: Vec<String> = sqlx::query_scalar(
        "SELECT id FROM chat.messages WHERE conversation_id = $1
         ORDER BY created_at, id LIMIT $2",
    )
    .bind(parent_id)
    .bind(i64::from(fork_message_index) + 1)
    .fetch_all(&mut *tx)
    .await?;
    let branch = sqlx::query_as::<_, ConversationRow>(
        "INSERT INTO chat.conversations
             (id, title, personality_id, message_count, created_at, updated_at, tenant_id,
              parent_conversation_id, fork_message_index, branch_label, strategy_id)
         SELECT $1, $3, personality_id, $7, $4, $4, tenant_id,
                id, $6, $8, strategy_id
         FROM chat.conversations
         WHERE id = $2 AND tenant_id = $5
         RETURNING *",
    )
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(parent_id)
    .bind(title)
    .bind(now_ms())
    .bind(tenant_id)
    .bind(fork_message_index)
    .bind(source_ids.len() as i32)
    .bind(branch_label)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(branch) = branch else {
        return Ok(None);
    };
    // Generated in message order, so the copies keep it within a millisecond.
    let copy_ids: Vec<String> = source_ids
        .iter()
        .map(|_| uuid::Uuid::now_v7().to_string())
        .collect();
    sqlx::query(
        "INSERT INTO chat.messages
             (id, conversation_id, role, content, model, provider, tokens_used,
              attachments_json, brain_context_json, created_at, creation_events_json,
              thinking_content, tool_calls_json, injection_score, citations_json, grounding_score)
         SELECT copy.new_id, $1, m.role, m.content, m.model, m.provider, m.tokens_used,
                m.attachments_json, m.brain_context_json, m.created_at, m.creation_events_json,
                m.thinking_content, m.tool_calls_json, m.injection_score, m.citations_json, m.grounding_score
         FROM unnest($2::text[], $3::text[]) AS copy(source_id, new_id)
         JOIN chat.messages m ON m.id = copy.source_id",
    )
    .bind(&branch.id)
    .bind(&source_ids)
    .bind(&copy_ids)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Some(branch))
}

/// A conversation within its branch tree (the TS `BranchTreeNode`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchTreeNode {
    pub conversation_id: String,
    pub title: String,
    pub fork_message_index: Option<i32>,
    pub branch_label: Option<String>,
    /// Always null, as in the TS gateway: a branch can mix models.
    pub model: Option<String>,
    pub quality_score: Option<f32>,
    pub message_count: i32,
    pub children: Vec<BranchTreeNode>,
}

#[derive(sqlx::FromRow)]
struct TreeRow {
    id: String,
    title: String,
    parent_conversation_id: Option<String>,
    fork_message_index: Option<i32>,
    branch_label: Option<String>,
    message_count: i32,
    quality_score: Option<f32>,
}

/// The whole tree the conversation belongs to, from its root.
pub async fn branch_tree(
    pool: &PgPool,
    id: &str,
    tenant_id: &str,
) -> Result<Option<BranchTreeNode>, sqlx::Error> {
    let rows = sqlx::query_as::<_, TreeRow>(
        "WITH RECURSIVE up AS (
           SELECT id, parent_conversation_id FROM chat.conversations
           WHERE id = $1 AND tenant_id = $2
           UNION
           SELECT c.id, c.parent_conversation_id FROM chat.conversations c
           JOIN up ON c.id = up.parent_conversation_id
           WHERE c.tenant_id = $2
         ), tree AS (
           SELECT id FROM up WHERE parent_conversation_id IS NULL
           UNION
           SELECT c.id FROM chat.conversations c
           JOIN tree ON c.parent_conversation_id = tree.id
           WHERE c.tenant_id = $2
         )
         SELECT c.id, c.title, c.parent_conversation_id, c.fork_message_index,
                c.branch_label, c.message_count, q.quality_score
         FROM tree
         JOIN chat.conversations c ON c.id = tree.id
         LEFT JOIN training.conversation_quality q ON q.conversation_id = c.id
         ORDER BY c.created_at, c.id",
    )
    .bind(id)
    .bind(tenant_id)
    .fetch_all(pool)
    .await?;

    fn node(row: TreeRow, by_parent: &mut HashMap<String, Vec<TreeRow>>) -> BranchTreeNode {
        let children = by_parent.remove(&row.id).unwrap_or_default();
        BranchTreeNode {
            conversation_id: row.id,
            title: row.title,
            fork_message_index: row.fork_message_index,
            branch_label: row.branch_label,
            model: None,
            quality_score: row.quality_score,
            message_count: row.message_count,
            children: children.into_iter().map(|c| node(c, by_parent)).collect(),
        }
    }
    let mut root = None;
    let mut by_parent: HashMap<String, Vec<TreeRow>> = HashMap::new();
    for row in rows {
        match row.parent_conversation_id.clone() {
            Some(parent) => by_parent.entry(parent).or_default().push(row),
            None => root = Some(row),
        }
    }
    Ok(root.map(|r| node(r, &mut by_parent)))
}

// ── What a chat prompt is composed from ─────────────────────────────────

/// The skills a personality can use: active, enabled, its own or global. Of
/// two with one name, its own wins.
pub async fn prompt_skills(
    pool: &PgPool,
    personality_id: Option<&str>,
) -> Result<Vec<SkillRow>, sqlx::Error> {
    sqlx::query_as::<_, SkillRow>(
        "SELECT DISTINCT ON (name) * FROM brain.skills
         WHERE enabled = true AND status = 'active'
           AND (personality_id = $1 OR personality_id IS NULL)
         ORDER BY name, (personality_id IS NOT NULL) DESC, usage_count DESC, created_at DESC",
    )
    .bind(personality_id)
    .fetch_all(pool)
    .await
}

/// Name and prompt text of a reasoning strategy.
pub async fn strategy_prompt(
    pool: &PgPool,
    id: &str,
) -> Result<Option<(String, String)>, sqlx::Error> {
    sqlx::query_as("SELECT name, prompt_prefix FROM soul.reasoning_strategies WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}
