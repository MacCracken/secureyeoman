//! Execution traces of agents (`agent_replay.traces`). The TS gateway recorded
//! them; this server reads what is there. As there, everything is in the
//! default tenant.

use serde::Serialize;
use sqlx::PgPool;

const TENANT: &str = "default";

/// Fields a trace does not have are left out, as in the TS gateway.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct TraceRow {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub personality_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub personality_name: Option<String>,
    pub model: String,
    pub provider: String,
    pub input: String,
    pub output: String,
    /// Empty in lists.
    pub steps: serde_json::Value,
    pub total_duration_ms: i64,
    pub total_input_tokens: i32,
    pub total_output_tokens: i32,
    pub total_cost_usd: f64,
    pub tool_iterations: i32,
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    pub tags: serde_json::Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub is_replay: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_trace_id: Option<String>,
    pub created_at: i64,
    pub tenant_id: String,
}

/// Which traces to list; `None` does not filter.
#[derive(Debug, Default)]
pub struct TraceFilter {
    pub conversation_id: Option<String>,
    pub personality_id: Option<String>,
    pub is_replay: Option<bool>,
    /// Traces with any of these.
    pub tags: Option<Vec<String>>,
}

/// A page of the traces, newest first, and how many match in all.
pub async fn list_traces(
    pool: &PgPool,
    filter: &TraceFilter,
    limit: i64,
    offset: i64,
) -> Result<(Vec<TraceRow>, i64), sqlx::Error> {
    let rows = sqlx::query_as::<_, TraceRow>(
        "SELECT id, conversation_id, personality_id, personality_name, model, provider, input,
                output, '[]'::jsonb AS steps, total_duration_ms, total_input_tokens,
                total_output_tokens, total_cost_usd, tool_iterations, success, error_message,
                tags, label, is_replay, source_trace_id, created_at, tenant_id
         FROM agent_replay.traces
         WHERE tenant_id = $1 AND ($2::text IS NULL OR conversation_id = $2)
           AND ($3::text IS NULL OR personality_id = $3)
           AND ($4::boolean IS NULL OR is_replay = $4)
           AND ($5::text[] IS NULL OR tags ?| $5)
         ORDER BY created_at DESC, id LIMIT $6 OFFSET $7",
    )
    .bind(TENANT)
    .bind(&filter.conversation_id)
    .bind(&filter.personality_id)
    .bind(filter.is_replay)
    .bind(&filter.tags)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    let total = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM agent_replay.traces
         WHERE tenant_id = $1 AND ($2::text IS NULL OR conversation_id = $2)
           AND ($3::text IS NULL OR personality_id = $3)
           AND ($4::boolean IS NULL OR is_replay = $4)
           AND ($5::text[] IS NULL OR tags ?| $5)",
    )
    .bind(TENANT)
    .bind(&filter.conversation_id)
    .bind(&filter.personality_id)
    .bind(filter.is_replay)
    .bind(&filter.tags)
    .fetch_one(pool)
    .await?;
    Ok((rows, total))
}

pub async fn get_trace(pool: &PgPool, id: &str) -> Result<Option<TraceRow>, sqlx::Error> {
    sqlx::query_as::<_, TraceRow>(
        "SELECT * FROM agent_replay.traces WHERE id = $1 AND tenant_id = $2",
    )
    .bind(id)
    .bind(TENANT)
    .fetch_optional(pool)
    .await
}

/// A trace and those it is a replay of, the original first. Empty when there is
/// no such trace.
pub async fn replay_chain(pool: &PgPool, id: &str) -> Result<Vec<TraceRow>, sqlx::Error> {
    sqlx::query_as::<_, TraceRow>(
        "WITH RECURSIVE chain AS (
             SELECT t.*, 1 AS position FROM agent_replay.traces t
             WHERE t.id = $1 AND t.tenant_id = $2
             UNION ALL
             SELECT t.*, c.position + 1 FROM agent_replay.traces t
             JOIN chain c ON t.id = c.source_trace_id
             WHERE t.tenant_id = $2 AND c.position < 20
         )
         SELECT * FROM chain ORDER BY position DESC",
    )
    .bind(id)
    .bind(TENANT)
    .fetch_all(pool)
    .await
}

pub async fn delete_trace(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let deleted = sqlx::query("DELETE FROM agent_replay.traces WHERE id = $1 AND tenant_id = $2")
        .bind(id)
        .bind(TENANT)
        .execute(pool)
        .await?;
    Ok(deleted.rows_affected() > 0)
}
