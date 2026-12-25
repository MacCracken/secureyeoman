//! MCP storage — servers, tools, credentials and config via PostgreSQL.

use serde::{Deserialize, Serialize};
use sqlx::PgPool;

use crate::privacy::redact::serialize_env_masked;

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct McpServerRow {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub transport: Option<String>,
    pub command: Option<String>,
    pub args: serde_json::Value,
    pub url: Option<String>,
    /// Holds API keys, so no answer has more of it than the names.
    #[serde(serialize_with = "serialize_env_masked")]
    pub env: Option<serde_json::Value>,
    pub enabled: Option<bool>,
    pub created_at: i64,
    pub updated_at: i64,
}

// `args` and `env` are nullable; a NULL reads as empty, as the TS storage
// mapped it.
pub async fn list_servers(pool: &PgPool) -> Result<Vec<McpServerRow>, sqlx::Error> {
    sqlx::query_as::<_, McpServerRow>(
        "SELECT id, name, description, transport, command, COALESCE(args, '[]') AS args, url,
                COALESCE(env, '{}') AS env, enabled, created_at, updated_at
         FROM mcp.servers ORDER BY name ASC",
    )
    .fetch_all(pool)
    .await
}

pub async fn get_server(
    db: impl sqlx::PgExecutor<'_>,
    id: &str,
) -> Result<Option<McpServerRow>, sqlx::Error> {
    sqlx::query_as::<_, McpServerRow>(
        "SELECT id, name, description, transport, command, COALESCE(args, '[]') AS args, url,
                COALESCE(env, '{}') AS env, enabled, created_at, updated_at
         FROM mcp.servers WHERE id = $1",
    )
    .bind(id)
    .fetch_optional(db)
    .await
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct McpToolRow {
    pub name: String,
    pub server_id: String,
    pub server_name: Option<String>,
    pub description: Option<String>,
    pub input_schema: Option<serde_json::Value>,
}

/// The tools of the enabled servers, or of one of them. A disabled server keeps
/// its manifest, so enabling it brings its tools back.
pub async fn list_tools(
    pool: &PgPool,
    server_id: Option<&str>,
) -> Result<Vec<McpToolRow>, sqlx::Error> {
    sqlx::query_as::<_, McpToolRow>(
        "SELECT t.name, t.server_id, s.name as server_name, t.description, t.input_schema
         FROM mcp.server_tools t
         JOIN mcp.servers s ON t.server_id = s.id
         WHERE COALESCE(s.enabled, true) AND ($1::text IS NULL OR s.id = $1)
         ORDER BY t.name ASC",
    )
    .bind(server_id)
    .fetch_all(pool)
    .await
}

/// A tool as a server's manifest describes it.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolManifest {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub input_schema: serde_json::Map<String, serde_json::Value>,
}

/// Replace the stored manifest of a server. A name listed twice keeps its
/// first entry.
pub async fn replace_tools(
    tx: &mut sqlx::PgTransaction<'_>,
    server_id: &str,
    tools: Vec<McpToolManifest>,
) -> Result<(), sqlx::Error> {
    sqlx::query("DELETE FROM mcp.server_tools WHERE server_id = $1")
        .bind(server_id)
        .execute(&mut **tx)
        .await?;
    let mut names = Vec::with_capacity(tools.len());
    let mut descriptions = Vec::with_capacity(tools.len());
    let mut schemas = Vec::with_capacity(tools.len());
    for tool in tools {
        names.push(tool.name);
        descriptions.push(tool.description);
        schemas.push(serde_json::Value::Object(tool.input_schema));
    }
    sqlx::query(
        "INSERT INTO mcp.server_tools (server_id, name, description, input_schema)
         SELECT $1, t.name, t.description, t.input_schema
         FROM UNNEST($2::text[], $3::text[], $4::jsonb[]) AS t(name, description, input_schema)
         ON CONFLICT (server_id, name) DO NOTHING",
    )
    .bind(server_id)
    .bind(names)
    .bind(descriptions)
    .bind(schemas)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// What the last health check of a server found.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct McpHealthRow {
    pub server_id: String,
    pub status: String,
    pub latency_ms: Option<i32>,
    pub consecutive_failures: i32,
    pub last_checked_at: Option<i64>,
    pub last_success_at: Option<i64>,
    pub last_error: Option<String>,
}

impl McpHealthRow {
    /// Of a server that is not checked, for the given reason.
    pub fn unknown(server_id: String, reason: &str) -> Self {
        Self {
            server_id,
            status: "unknown".to_string(),
            latency_ms: None,
            consecutive_failures: 0,
            last_checked_at: None,
            last_success_at: None,
            last_error: Some(reason.to_string()),
        }
    }
}

/// The health of every server, or of one of them; `unknown` for those that
/// were never checked.
pub async fn list_health(
    pool: &PgPool,
    server_id: Option<&str>,
) -> Result<Vec<McpHealthRow>, sqlx::Error> {
    sqlx::query_as::<_, McpHealthRow>(
        "SELECT s.id AS server_id, COALESCE(h.status, 'unknown') AS status, h.latency_ms,
                COALESCE(h.consecutive_failures, 0) AS consecutive_failures,
                h.last_checked_at, h.last_success_at, h.last_error
         FROM mcp.servers s
         LEFT JOIN mcp.server_health h ON h.server_id = s.id
         WHERE $1::text IS NULL OR s.id = $1
         ORDER BY s.name ASC",
    )
    .bind(server_id)
    .fetch_all(pool)
    .await
}

/// How many checks in a row must fail for `unhealthy` instead of `degraded`.
const UNHEALTHY_AFTER: i32 = 5;

/// Record a check: the latency in milliseconds, or what went wrong.
pub async fn record_health(
    pool: &PgPool,
    server_id: &str,
    outcome: &Result<i32, String>,
    now: i64,
) -> Result<McpHealthRow, sqlx::Error> {
    sqlx::query_as::<_, McpHealthRow>(
        "INSERT INTO mcp.server_health AS h
             (server_id, status, latency_ms, consecutive_failures, last_checked_at,
              last_success_at, last_error)
         VALUES ($1, CASE WHEN $3::text IS NULL THEN 'healthy' ELSE 'degraded' END, $2,
                 CASE WHEN $3 IS NULL THEN 0 ELSE 1 END, $4,
                 CASE WHEN $3 IS NULL THEN $4::bigint END, $3)
         ON CONFLICT (server_id) DO UPDATE SET
             status = CASE WHEN $3 IS NULL THEN 'healthy'
                           WHEN h.consecutive_failures + 1 >= $5 THEN 'unhealthy'
                           ELSE 'degraded' END,
             latency_ms = EXCLUDED.latency_ms,
             consecutive_failures =
                 CASE WHEN $3 IS NULL THEN 0 ELSE h.consecutive_failures + 1 END,
             last_checked_at = EXCLUDED.last_checked_at,
             last_success_at = COALESCE(EXCLUDED.last_success_at, h.last_success_at),
             last_error = EXCLUDED.last_error
         RETURNING server_id, status, latency_ms, consecutive_failures, last_checked_at,
                   last_success_at, last_error",
    )
    .bind(server_id)
    .bind(outcome.as_ref().ok())
    .bind(outcome.as_ref().err())
    .bind(now)
    .bind(UNHEALTHY_AFTER)
    .fetch_one(pool)
    .await
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct McpConfigRow {
    pub key: String,
    pub value: String,
}

pub async fn list_credential_keys(
    pool: &PgPool,
    server_id: &str,
) -> Result<Vec<String>, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT key FROM mcp.server_credentials WHERE server_id = $1 ORDER BY key ASC",
    )
    .bind(server_id)
    .fetch_all(pool)
    .await
}

/// Store or replace a credential; a foreign key error when there is no such
/// server.
pub async fn save_credential(
    pool: &PgPool,
    server_id: &str,
    key: &str,
    encrypted_value: &str,
    now: i64,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO mcp.server_credentials (server_id, key, encrypted_value, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $4)
         ON CONFLICT (server_id, key) DO UPDATE SET
             encrypted_value = EXCLUDED.encrypted_value, updated_at = EXCLUDED.updated_at",
    )
    .bind(server_id)
    .bind(key)
    .bind(encrypted_value)
    .bind(now)
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn delete_server_credential(
    pool: &PgPool,
    server_id: &str,
    key: &str,
) -> Result<bool, sqlx::Error> {
    let result =
        sqlx::query("DELETE FROM mcp.server_credentials WHERE server_id = $1 AND key = $2")
            .bind(server_id)
            .bind(key)
            .execute(pool)
            .await?;
    Ok(result.rows_affected() > 0)
}

pub async fn get_config(db: impl sqlx::PgExecutor<'_>) -> Result<Vec<McpConfigRow>, sqlx::Error> {
    sqlx::query_as::<_, McpConfigRow>("SELECT key, value FROM mcp.config ORDER BY key ASC")
        .fetch_all(db)
        .await
}
