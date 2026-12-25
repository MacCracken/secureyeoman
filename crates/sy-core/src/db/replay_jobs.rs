//! Replay jobs — conversations run again on another model — in
//! `chat.replay_jobs`.

use serde::Serialize;
use sqlx::PgPool;

use crate::db::chat::ConversationRow;

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

/// A conversation being run again on another model (the TS `ReplayJob`).
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ReplayJobRow {
    pub id: String,
    pub status: String,
    pub source_conversation_ids: Vec<String>,
    pub replay_model: String,
    pub replay_provider: String,
    pub replay_personality_id: Option<String>,
    pub total_conversations: i32,
    pub completed_conversations: i32,
    pub failed_conversations: i32,
    pub error_message: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// What to replay a conversation with.
pub struct NewReplay<'a> {
    pub provider: &'a str,
    pub model: &'a str,
    pub personality_id: Option<&'a str>,
}

/// Record a replay of `source`: the running job and the empty conversation it
/// fills.
pub async fn create_replay(
    pool: &PgPool,
    source: &ConversationRow,
    replay: &NewReplay<'_>,
) -> Result<(ConversationRow, String), sqlx::Error> {
    let now = now_ms();
    let job_id = uuid::Uuid::now_v7().to_string();
    let mut tx = pool.begin().await?;
    let branch = sqlx::query_as::<_, ConversationRow>(
        "INSERT INTO chat.conversations
             (id, title, personality_id, created_at, updated_at, tenant_id,
              parent_conversation_id, fork_message_index, branch_label, strategy_id)
         VALUES ($1, $2, $3, $4, $4, $5, $6, 0, $7, $8)
         RETURNING *",
    )
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(format!("Replay: {} [{}]", source.title, replay.model))
    .bind(replay.personality_id.or(source.personality_id.as_deref()))
    .bind(now)
    .bind(&source.tenant_id)
    .bind(&source.id)
    .bind(format!("replay:{}", replay.model))
    .bind(&source.strategy_id)
    .fetch_one(&mut *tx)
    .await?;
    sqlx::query(
        "INSERT INTO chat.replay_jobs
             (id, status, source_conversation_ids, replay_model, replay_provider,
              replay_personality_id, total_conversations, created_at, updated_at)
         VALUES ($1, 'running', ARRAY[$2], $3, $4, $5, 1, $6, $6)",
    )
    .bind(&job_id)
    .bind(&source.id)
    .bind(replay.model)
    .bind(replay.provider)
    .bind(replay.personality_id)
    .bind(now)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok((branch, job_id))
}

/// Record how a replay ended: `failed` with the reason, if there is one, else
/// `completed`.
pub async fn finish_replay(
    pool: &PgPool,
    job_id: &str,
    failure: Option<&str>,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE chat.replay_jobs
         SET status = CASE WHEN $2::text IS NULL THEN 'completed' ELSE 'failed' END,
             completed_conversations = CASE WHEN $2::text IS NULL THEN 1 ELSE 0 END,
             failed_conversations = CASE WHEN $2::text IS NULL THEN 0 ELSE 1 END,
             error_message = $2, updated_at = $3
         WHERE id = $1",
    )
    .bind(job_id)
    .bind(failure)
    .bind(now_ms())
    .execute(pool)
    .await?;
    Ok(())
}

/// Newest first.
pub async fn list_jobs(
    pool: &PgPool,
    limit: i64,
    offset: i64,
) -> Result<Vec<ReplayJobRow>, sqlx::Error> {
    sqlx::query_as::<_, ReplayJobRow>(
        "SELECT * FROM chat.replay_jobs ORDER BY created_at DESC LIMIT $1 OFFSET $2",
    )
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await
}

pub async fn get_job(pool: &PgPool, job_id: &str) -> Result<Option<ReplayJobRow>, sqlx::Error> {
    sqlx::query_as::<_, ReplayJobRow>("SELECT * FROM chat.replay_jobs WHERE id = $1")
        .bind(job_id)
        .fetch_optional(pool)
        .await
}
