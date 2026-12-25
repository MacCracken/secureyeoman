//! Agent storage — profiles, delegations, swarms, councils and teams via
//! PostgreSQL.

use serde::{Deserialize, Serialize};
use sqlx::PgPool;

use crate::db::marketplace::MarketplaceSkillRow;

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct AgentProfileRow {
    pub id: String,
    pub name: String,
    pub description: String,
    pub system_prompt: String,
    pub max_token_budget: i32,
    pub allowed_tools: serde_json::Value,
    pub default_model: Option<String>,
    pub is_builtin: bool,
    /// Unix ms in responses, as all times here.
    #[serde(with = "chrono::serde::ts_milliseconds")]
    pub created_at: chrono::DateTime<chrono::Utc>,
    #[serde(with = "chrono::serde::ts_milliseconds")]
    pub updated_at: chrono::DateTime<chrono::Utc>,
    pub r#type: String,
    pub command: Option<String>,
    pub command_args: Option<serde_json::Value>,
    /// Masked in every response: readers of profiles (operators, auditors)
    /// must not get the credentials a command runs with.
    #[serde(serialize_with = "crate::privacy::redact::serialize_env_masked")]
    pub command_env: Option<serde_json::Value>,
    pub mcp_tool: Option<String>,
    pub mcp_tool_input: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct DelegationRow {
    pub id: String,
    pub parent_delegation_id: Option<String>,
    pub profile_id: String,
    pub task: String,
    pub context: Option<String>,
    pub status: String,
    pub result: Option<String>,
    pub error: Option<String>,
    pub depth: i32,
    pub max_depth: i32,
    pub token_budget: i32,
    pub tokens_used_prompt: i32,
    pub tokens_used_completion: i32,
    pub timeout_ms: i32,
    /// Unix ms in responses: clients subtract these.
    #[serde(with = "chrono::serde::ts_milliseconds_option")]
    pub started_at: Option<chrono::DateTime<chrono::Utc>>,
    #[serde(with = "chrono::serde::ts_milliseconds_option")]
    pub completed_at: Option<chrono::DateTime<chrono::Utc>>,
    #[serde(with = "chrono::serde::ts_milliseconds")]
    pub created_at: chrono::DateTime<chrono::Utc>,
    pub initiated_by: Option<String>,
    pub correlation_id: Option<String>,
}

/// A delegation in progress, as the dashboard's active list shows it.
#[derive(Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ActiveDelegationRow {
    pub delegation_id: String,
    pub profile_id: String,
    pub profile_name: String,
    pub task: String,
    pub status: String,
    pub depth: i32,
    pub tokens_used: i32,
    pub token_budget: i32,
    #[serde(with = "chrono::serde::ts_milliseconds")]
    pub started_at: chrono::DateTime<chrono::Utc>,
    pub elapsed_ms: i64,
}

pub async fn list_profiles(pool: &PgPool) -> Result<Vec<AgentProfileRow>, sqlx::Error> {
    sqlx::query_as::<_, AgentProfileRow>(
        "SELECT * FROM agents.profiles ORDER BY is_builtin DESC, name ASC",
    )
    .fetch_all(pool)
    .await
}

pub async fn get_profile(pool: &PgPool, id: &str) -> Result<Option<AgentProfileRow>, sqlx::Error> {
    sqlx::query_as::<_, AgentProfileRow>("SELECT * FROM agents.profiles WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

/// The profile a definition or a request means by `name`: its id, its name in
/// any case, or a built-in's short name (`context-engineer`, which is the id
/// `builtin-context-engineer`). An exact match wins.
pub async fn find_profile(
    pool: &PgPool,
    name: &str,
) -> Result<Option<AgentProfileRow>, sqlx::Error> {
    sqlx::query_as::<_, AgentProfileRow>(
        "SELECT * FROM agents.profiles
         WHERE id = $1 OR LOWER(name) = LOWER($1) OR id = 'builtin-' || LOWER($1)
         ORDER BY id = $1 DESC, name = $1 DESC, LOWER(name) = LOWER($1) DESC, id
         LIMIT 1",
    )
    .bind(name)
    .fetch_optional(pool)
    .await
}

/// Get an agent by ID (alias for get_profile, used by /agents/{id} route).
pub async fn get_agent(pool: &PgPool, id: &str) -> Result<Option<AgentProfileRow>, sqlx::Error> {
    get_profile(pool, id).await
}

#[allow(clippy::too_many_arguments)]
pub async fn create_profile(
    pool: &PgPool,
    id: &str,
    name: &str,
    description: &str,
    system_prompt: &str,
    allowed_tools: &serde_json::Value,
    default_model: Option<&str>,
    max_token_budget: i32,
    profile_type: &str,
) -> Result<AgentProfileRow, sqlx::Error> {
    sqlx::query_as::<_, AgentProfileRow>(
        "INSERT INTO agents.profiles (id, name, description, system_prompt, allowed_tools, default_model, max_token_budget, type)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING *",
    )
    .bind(id)
    .bind(name)
    .bind(description)
    .bind(system_prompt)
    .bind(allowed_tools)
    .bind(default_model)
    .bind(max_token_budget)
    .bind(profile_type)
    .fetch_one(pool)
    .await
}

pub async fn delete_profile(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM agents.profiles WHERE id = $1 AND is_builtin = false")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}

/// A page of delegations, newest first, and how many match in all.
pub async fn list_delegations(
    pool: &PgPool,
    status: Option<&str>,
    profile_id: Option<&str>,
    limit: i64,
    offset: i64,
) -> Result<(Vec<DelegationRow>, i64), sqlx::Error> {
    let rows = sqlx::query_as::<_, DelegationRow>(
        "SELECT * FROM agents.delegations
         WHERE ($1::text IS NULL OR status = $1) AND ($2::text IS NULL OR profile_id = $2)
         ORDER BY created_at DESC LIMIT $3 OFFSET $4",
    )
    .bind(status)
    .bind(profile_id)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    let total = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM agents.delegations
         WHERE ($1::text IS NULL OR status = $1) AND ($2::text IS NULL OR profile_id = $2)",
    )
    .bind(status)
    .bind(profile_id)
    .fetch_one(pool)
    .await?;
    Ok((rows, total))
}

/// The delegations in progress, newest first.
pub async fn list_active_delegations(
    pool: &PgPool,
    limit: i64,
    offset: i64,
) -> Result<Vec<ActiveDelegationRow>, sqlx::Error> {
    sqlx::query_as::<_, ActiveDelegationRow>(
        "SELECT d.id AS delegation_id, d.profile_id, p.name AS profile_name, d.task, d.status,
                d.depth, d.tokens_used_prompt + d.tokens_used_completion AS tokens_used,
                d.token_budget, COALESCE(d.started_at, d.created_at) AS started_at,
                (EXTRACT(EPOCH FROM NOW() - COALESCE(d.started_at, d.created_at)) * 1000)::bigint
                    AS elapsed_ms
         FROM agents.delegations d JOIN agents.profiles p ON p.id = d.profile_id
         WHERE d.status IN ('pending', 'running')
         ORDER BY d.created_at DESC LIMIT $1 OFFSET $2",
    )
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await
}

pub async fn get_delegation(pool: &PgPool, id: &str) -> Result<Option<DelegationRow>, sqlx::Error> {
    sqlx::query_as::<_, DelegationRow>("SELECT * FROM agents.delegations WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

/// A delegation about to run.
pub struct NewDelegation<'a> {
    pub profile_id: &'a str,
    pub task: &'a str,
    pub context: Option<&'a str>,
    pub max_depth: i32,
    pub token_budget: i32,
    pub timeout_ms: i32,
    pub initiated_by: &'a str,
    /// The run the agent works for.
    pub correlation_id: Option<&'a str>,
}

/// Put a delegation on record as running.
pub async fn create_delegation(
    pool: &PgPool,
    id: &str,
    new: &NewDelegation<'_>,
) -> Result<DelegationRow, sqlx::Error> {
    sqlx::query_as::<_, DelegationRow>(
        "INSERT INTO agents.delegations (id, profile_id, task, context, status, max_depth, token_budget, timeout_ms, started_at, initiated_by, correlation_id)
         VALUES ($1, $2, $3, $4, 'running', $5, $6, $7, NOW(), $8, $9)
         RETURNING *",
    )
    .bind(id)
    .bind(new.profile_id)
    .bind(new.task)
    .bind(new.context)
    .bind(new.max_depth)
    .bind(new.token_budget)
    .bind(new.timeout_ms)
    .bind(new.initiated_by)
    .bind(new.correlation_id)
    .fetch_one(pool)
    .await
}

/// How a delegation ended.
pub struct DelegationOutcome {
    /// `completed`, `failed` or `timeout`.
    pub status: &'static str,
    pub result: Option<String>,
    pub error: Option<String>,
    pub tokens_prompt: i32,
    pub tokens_completion: i32,
}

/// Record how a delegation ended and return it. One that was cancelled in the
/// meantime stays cancelled.
pub async fn finish_delegation(
    pool: &PgPool,
    id: &str,
    outcome: &DelegationOutcome,
) -> Result<Option<DelegationRow>, sqlx::Error> {
    sqlx::query(
        "UPDATE agents.delegations SET
            status = $2, result = $3, error = $4, tokens_used_prompt = $5,
            tokens_used_completion = $6, completed_at = NOW()
         WHERE id = $1 AND status = 'running'",
    )
    .bind(id)
    .bind(outcome.status)
    .bind(outcome.result.as_deref())
    .bind(outcome.error.as_deref())
    .bind(outcome.tokens_prompt)
    .bind(outcome.tokens_completion)
    .execute(pool)
    .await?;
    get_delegation(pool, id).await
}

/// A delegation and everything it delegated on, parents first.
pub async fn delegation_tree(pool: &PgPool, id: &str) -> Result<Vec<DelegationRow>, sqlx::Error> {
    sqlx::query_as::<_, DelegationRow>(
        "WITH RECURSIVE tree AS (
             SELECT d.*, 0 AS level FROM agents.delegations d WHERE d.id = $1
             UNION ALL
             SELECT d.*, t.level + 1 FROM agents.delegations d
             JOIN tree t ON d.parent_delegation_id = t.id
             WHERE t.level < 50
         )
         SELECT * FROM tree ORDER BY level, created_at LIMIT 1000",
    )
    .bind(id)
    .fetch_all(pool)
    .await
}

/// Cancel a delegation by ID.
pub async fn cancel_delegation(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query(
        "UPDATE agents.delegations SET status = 'cancelled', completed_at = NOW()
         WHERE id = $1 AND status IN ('pending', 'running')",
    )
    .bind(id)
    .execute(pool)
    .await?;
    Ok(result.rows_affected() > 0)
}

/// Update an existing profile (partial update). `default_model` tells "leave
/// it" (`None`) from "clear it" (`Some(None)`).
#[allow(clippy::too_many_arguments)]
pub async fn update_profile(
    pool: &PgPool,
    id: &str,
    name: Option<&str>,
    description: Option<&str>,
    system_prompt: Option<&str>,
    allowed_tools: Option<&serde_json::Value>,
    default_model: Option<Option<&str>>,
    max_token_budget: Option<i32>,
) -> Result<Option<AgentProfileRow>, sqlx::Error> {
    // Check builtin guard
    let existing = get_profile(pool, id).await?;
    match existing {
        None => return Ok(None),
        Some(ref p) if p.is_builtin => return Ok(None),
        _ => {}
    }
    sqlx::query_as::<_, AgentProfileRow>(
        "UPDATE agents.profiles SET
            name = COALESCE($2, name),
            description = COALESCE($3, description),
            system_prompt = COALESCE($4, system_prompt),
            allowed_tools = COALESCE($5, allowed_tools),
            default_model = CASE WHEN $6 THEN $7 ELSE default_model END,
            max_token_budget = COALESCE($8, max_token_budget),
            updated_at = NOW()
         WHERE id = $1 RETURNING *",
    )
    .bind(id)
    .bind(name)
    .bind(description)
    .bind(system_prompt)
    .bind(allowed_tools)
    .bind(default_model.is_some())
    .bind(default_model.flatten())
    .bind(max_token_budget)
    .fetch_optional(pool)
    .await
}

/// What an agent and its model said to each other. The TS gateway recorded it.
#[derive(Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct DelegationMessageRow {
    pub id: String,
    pub delegation_id: String,
    pub role: String,
    pub content: Option<String>,
    pub tool_calls: Option<serde_json::Value>,
    pub tool_result: Option<serde_json::Value>,
    pub token_count: i32,
    #[serde(with = "chrono::serde::ts_milliseconds")]
    pub created_at: chrono::DateTime<chrono::Utc>,
}

pub async fn get_delegation_messages(
    pool: &PgPool,
    delegation_id: &str,
) -> Result<Vec<DelegationMessageRow>, sqlx::Error> {
    sqlx::query_as::<_, DelegationMessageRow>(
        "SELECT * FROM agents.delegation_messages WHERE delegation_id = $1
         ORDER BY created_at, id LIMIT 10000",
    )
    .bind(delegation_id)
    .fetch_all(pool)
    .await
}

// ── Settings ───────────────────────────────────────────────────────────────

/// Kept in `system_preferences` under the key of the TS gateway.
const DELEGATION_ENABLED: &str = "agents.delegation.enabled";

/// Whether delegation was switched on; off until it is.
pub async fn delegation_enabled(pool: &PgPool) -> Result<bool, sqlx::Error> {
    let value: Option<String> =
        sqlx::query_scalar("SELECT value FROM system_preferences WHERE key = $1")
            .bind(DELEGATION_ENABLED)
            .fetch_optional(pool)
            .await?;
    Ok(value.as_deref() == Some("true"))
}

pub async fn set_delegation_enabled(pool: &PgPool, enabled: bool) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO system_preferences (key, value, updated_at) VALUES ($1, $2, $3)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at",
    )
    .bind(DELEGATION_ENABLED)
    .bind(enabled.to_string())
    .bind(now_ms())
    .execute(pool)
    .await?;
    Ok(())
}

// ── Swarm Templates & Runs ─────────────────────────────────────────────────
//
// The times of swarms, councils and teams are unix milliseconds.

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct SwarmTemplateRow {
    pub id: String,
    pub name: String,
    pub description: String,
    pub strategy: String,
    pub roles: serde_json::Value,
    pub coordinator_profile: Option<String>,
    pub is_builtin: bool,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct SwarmRunRow {
    pub id: String,
    pub template_id: String,
    pub template_name: String,
    pub task: String,
    pub context: Option<String>,
    pub status: String,
    pub strategy: String,
    pub result: Option<String>,
    pub error: Option<String>,
    pub token_budget: i32,
    pub tokens_used_prompt: i32,
    pub tokens_used_completion: i32,
    pub created_at: i64,
    pub started_at: Option<i64>,
    pub completed_at: Option<i64>,
    pub initiated_by: Option<String>,
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct SwarmMemberRow {
    pub id: String,
    pub swarm_run_id: String,
    pub role: String,
    pub profile_name: String,
    pub delegation_id: Option<String>,
    pub status: String,
    pub result: Option<String>,
    pub seq_order: i32,
    pub created_at: i64,
    pub started_at: Option<i64>,
    pub completed_at: Option<i64>,
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// A page of the templates, built-in ones first, and how many there are.
pub async fn list_swarm_templates(
    pool: &PgPool,
    limit: i64,
    offset: i64,
) -> Result<(Vec<SwarmTemplateRow>, i64), sqlx::Error> {
    let rows = sqlx::query_as::<_, SwarmTemplateRow>(
        "SELECT * FROM agents.swarm_templates ORDER BY is_builtin DESC, name ASC LIMIT $1 OFFSET $2",
    )
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    let total = sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM agents.swarm_templates")
        .fetch_one(pool)
        .await?;
    Ok((rows, total))
}

pub async fn get_swarm_template(
    pool: &PgPool,
    id: &str,
) -> Result<Option<SwarmTemplateRow>, sqlx::Error> {
    sqlx::query_as::<_, SwarmTemplateRow>("SELECT * FROM agents.swarm_templates WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

pub async fn create_swarm_template(
    pool: &PgPool,
    name: &str,
    description: &str,
    strategy: &str,
    roles: &serde_json::Value,
    coordinator_profile: Option<&str>,
) -> Result<SwarmTemplateRow, sqlx::Error> {
    sqlx::query_as::<_, SwarmTemplateRow>(
        "INSERT INTO agents.swarm_templates (id, name, description, strategy, roles, coordinator_profile, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *",
    )
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(name)
    .bind(description)
    .bind(strategy)
    .bind(roles)
    .bind(coordinator_profile)
    .bind(now_ms())
    .fetch_one(pool)
    .await
}

/// Change the given fields of a template that is not built in;
/// `coordinator_profile` tells "leave it" (`None`) from "clear it"
/// (`Some(None)`).
pub async fn update_swarm_template(
    pool: &PgPool,
    id: &str,
    name: Option<&str>,
    description: Option<&str>,
    strategy: Option<&str>,
    roles: Option<&serde_json::Value>,
    coordinator_profile: Option<Option<&str>>,
) -> Result<Option<SwarmTemplateRow>, sqlx::Error> {
    sqlx::query_as::<_, SwarmTemplateRow>(
        "UPDATE agents.swarm_templates SET
            name = COALESCE($2, name),
            description = COALESCE($3, description),
            strategy = COALESCE($4, strategy),
            roles = COALESCE($5, roles),
            coordinator_profile = CASE WHEN $6 THEN $7 ELSE coordinator_profile END
         WHERE id = $1 AND NOT is_builtin RETURNING *",
    )
    .bind(id)
    .bind(name)
    .bind(description)
    .bind(strategy)
    .bind(roles)
    .bind(coordinator_profile.is_some())
    .bind(coordinator_profile.flatten())
    .fetch_optional(pool)
    .await
}

/// Delete a template that is not built in, with its runs: a run cannot be
/// without its template. Returns the runs that were still in progress, or
/// `None` when there is no such template.
pub async fn delete_swarm_template(
    pool: &PgPool,
    id: &str,
) -> Result<Option<Vec<String>>, sqlx::Error> {
    let mut tx = pool.begin().await?;
    let found = sqlx::query_scalar::<_, String>(
        "SELECT id FROM agents.swarm_templates WHERE id = $1 AND NOT is_builtin FOR UPDATE",
    )
    .bind(id)
    .fetch_optional(&mut *tx)
    .await?;
    if found.is_none() {
        return Ok(None);
    }
    let active = sqlx::query_scalar(
        "SELECT id FROM agents.swarm_runs
         WHERE template_id = $1 AND status IN ('pending', 'running')",
    )
    .bind(id)
    .fetch_all(&mut *tx)
    .await?;
    sqlx::query("DELETE FROM agents.swarm_runs WHERE template_id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM agents.swarm_templates WHERE id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Some(active))
}

/// A page of the runs, newest first, and how many match in all.
pub async fn list_swarm_runs(
    pool: &PgPool,
    status: Option<&str>,
    limit: i64,
    offset: i64,
) -> Result<(Vec<SwarmRunRow>, i64), sqlx::Error> {
    let rows = sqlx::query_as::<_, SwarmRunRow>(
        "SELECT * FROM agents.swarm_runs WHERE $1::text IS NULL OR status = $1
         ORDER BY created_at DESC LIMIT $2 OFFSET $3",
    )
    .bind(status)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    let total = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM agents.swarm_runs WHERE $1::text IS NULL OR status = $1",
    )
    .bind(status)
    .fetch_one(pool)
    .await?;
    Ok((rows, total))
}

pub async fn get_swarm_run(pool: &PgPool, id: &str) -> Result<Option<SwarmRunRow>, sqlx::Error> {
    sqlx::query_as::<_, SwarmRunRow>("SELECT * FROM agents.swarm_runs WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

/// The members of a run, in the order they were asked.
pub async fn list_swarm_members(
    pool: &PgPool,
    run_id: &str,
) -> Result<Vec<SwarmMemberRow>, sqlx::Error> {
    sqlx::query_as::<_, SwarmMemberRow>(
        "SELECT * FROM agents.swarm_members WHERE swarm_run_id = $1 ORDER BY seq_order, id",
    )
    .bind(run_id)
    .fetch_all(pool)
    .await
}

pub async fn create_swarm_run(
    pool: &PgPool,
    template: &SwarmTemplateRow,
    task: &str,
    context: Option<&str>,
    token_budget: i32,
) -> Result<SwarmRunRow, sqlx::Error> {
    sqlx::query_as::<_, SwarmRunRow>(
        "INSERT INTO agents.swarm_runs (id, template_id, template_name, strategy, task, context, token_budget, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *",
    )
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(&template.id)
    .bind(&template.name)
    .bind(&template.strategy)
    .bind(task)
    .bind(context)
    .bind(token_budget)
    .bind(now_ms())
    .fetch_one(pool)
    .await
}

/// `false` when the run is not pending any more.
pub async fn start_swarm_run(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query(
        "UPDATE agents.swarm_runs SET status = 'running', started_at = $2
         WHERE id = $1 AND status = 'pending'",
    )
    .bind(id)
    .bind(now_ms())
    .execute(pool)
    .await?;
    Ok(result.rows_affected() > 0)
}

/// Record how a run ended: with a result or an error, and with the tokens used
/// for prompts and answers. One that is over already stays as it is.
pub async fn finish_swarm_run(
    pool: &PgPool,
    id: &str,
    ended: &Result<String, String>,
    (tokens_prompt, tokens_completion): (i32, i32),
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE agents.swarm_runs SET status = $2, result = $3, error = $4,
                tokens_used_prompt = $5, tokens_used_completion = $6, completed_at = $7
         WHERE id = $1 AND status IN ('pending', 'running')",
    )
    .bind(id)
    .bind(status_of(ended))
    .bind(ended.as_ref().ok())
    .bind(ended.as_ref().err())
    .bind(tokens_prompt)
    .bind(tokens_completion)
    .bind(now_ms())
    .execute(pool)
    .await?;
    Ok(())
}

fn status_of(ended: &Result<String, String>) -> &'static str {
    if ended.is_ok() { "completed" } else { "failed" }
}

/// `false` when there is no such run or it is over.
pub async fn cancel_swarm_run(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query(
        "UPDATE agents.swarm_runs SET status = 'cancelled', completed_at = $2
         WHERE id = $1 AND status IN ('pending', 'running')",
    )
    .bind(id)
    .bind(now_ms())
    .execute(pool)
    .await?;
    Ok(result.rows_affected() > 0)
}

/// Add an agent that now works for a run, and return its id.
pub async fn start_swarm_member(
    pool: &PgPool,
    run_id: &str,
    role: &str,
    profile_name: &str,
    seq_order: i32,
) -> Result<String, sqlx::Error> {
    sqlx::query_scalar(
        "INSERT INTO agents.swarm_members (id, swarm_run_id, role, profile_name, seq_order, status, created_at, started_at)
         VALUES ($1, $2, $3, $4, $5, 'running', $6, $6) RETURNING id",
    )
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(run_id)
    .bind(role)
    .bind(profile_name)
    .bind(seq_order)
    .bind(now_ms())
    .fetch_one(pool)
    .await
}

/// Record how a member did. The table has no column for an error; the TS
/// gateway put it in the result.
pub async fn finish_swarm_member(
    pool: &PgPool,
    id: &str,
    ended: &Result<String, String>,
    delegation_id: Option<&str>,
) -> Result<(), sqlx::Error> {
    let result = ended.clone().unwrap_or_else(|e| format!("Error: {e}"));
    sqlx::query(
        "UPDATE agents.swarm_members SET status = $2, result = $3, delegation_id = $4,
                completed_at = $5
         WHERE id = $1 AND status = 'running'",
    )
    .bind(id)
    .bind(status_of(ended))
    .bind(result)
    .bind(delegation_id)
    .bind(now_ms())
    .execute(pool)
    .await?;
    Ok(())
}

// ── Council Templates & Runs ───────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct CouncilTemplateRow {
    pub id: String,
    pub name: String,
    pub description: String,
    pub members: serde_json::Value,
    pub facilitator_profile: String,
    pub deliberation_strategy: String,
    pub max_rounds: i32,
    pub voting_strategy: String,
    pub is_builtin: bool,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct CouncilRunRow {
    pub id: String,
    pub template_id: String,
    pub template_name: String,
    pub topic: String,
    pub context: Option<String>,
    pub status: String,
    pub deliberation_strategy: String,
    pub max_rounds: i32,
    pub completed_rounds: i32,
    /// `Error: …` when the run failed: the table has no column for errors.
    pub decision: Option<String>,
    pub consensus: Option<String>,
    pub dissents: Option<serde_json::Value>,
    pub reasoning: Option<String>,
    pub confidence: Option<f64>,
    pub token_budget: i32,
    pub tokens_used: i32,
    pub created_at: i64,
    pub started_at: Option<i64>,
    pub completed_at: Option<i64>,
    pub initiated_by: Option<String>,
}

/// What a member said in a round.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct CouncilPositionRow {
    pub id: String,
    pub council_run_id: String,
    pub member_role: String,
    pub profile_name: String,
    pub round: i32,
    pub position: String,
    pub confidence: f64,
    pub key_points: serde_json::Value,
    pub agreements: serde_json::Value,
    pub disagreements: serde_json::Value,
    pub created_at: i64,
}

/// A page of the templates, built-in ones first, and how many there are.
pub async fn list_council_templates(
    pool: &PgPool,
    limit: i64,
    offset: i64,
) -> Result<(Vec<CouncilTemplateRow>, i64), sqlx::Error> {
    let rows = sqlx::query_as::<_, CouncilTemplateRow>(
        "SELECT * FROM agents.council_templates ORDER BY is_builtin DESC, name ASC LIMIT $1 OFFSET $2",
    )
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    let total = sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM agents.council_templates")
        .fetch_one(pool)
        .await?;
    Ok((rows, total))
}

pub async fn get_council_template(
    pool: &PgPool,
    id: &str,
) -> Result<Option<CouncilTemplateRow>, sqlx::Error> {
    sqlx::query_as::<_, CouncilTemplateRow>("SELECT * FROM agents.council_templates WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

/// The fields of a new council template.
pub struct NewCouncilTemplate<'a> {
    pub name: &'a str,
    pub description: &'a str,
    pub members: &'a serde_json::Value,
    pub facilitator_profile: &'a str,
    pub deliberation_strategy: &'a str,
    pub max_rounds: i32,
    pub voting_strategy: &'a str,
}

pub async fn create_council_template(
    pool: &PgPool,
    new: &NewCouncilTemplate<'_>,
) -> Result<CouncilTemplateRow, sqlx::Error> {
    sqlx::query_as::<_, CouncilTemplateRow>(
        "INSERT INTO agents.council_templates (id, name, description, members, facilitator_profile, deliberation_strategy, max_rounds, voting_strategy, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *",
    )
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(new.name)
    .bind(new.description)
    .bind(new.members)
    .bind(new.facilitator_profile)
    .bind(new.deliberation_strategy)
    .bind(new.max_rounds)
    .bind(new.voting_strategy)
    .bind(now_ms())
    .fetch_one(pool)
    .await
}

/// The fields of a council template to change.
#[derive(Default)]
pub struct CouncilTemplateChanges<'a> {
    pub name: Option<&'a str>,
    pub description: Option<&'a str>,
    pub members: Option<&'a serde_json::Value>,
    pub facilitator_profile: Option<&'a str>,
    pub deliberation_strategy: Option<&'a str>,
    pub max_rounds: Option<i32>,
    pub voting_strategy: Option<&'a str>,
}

/// Change a template that is not built in.
pub async fn update_council_template(
    pool: &PgPool,
    id: &str,
    changes: &CouncilTemplateChanges<'_>,
) -> Result<Option<CouncilTemplateRow>, sqlx::Error> {
    sqlx::query_as::<_, CouncilTemplateRow>(
        "UPDATE agents.council_templates SET
            name = COALESCE($2, name),
            description = COALESCE($3, description),
            members = COALESCE($4, members),
            facilitator_profile = COALESCE($5, facilitator_profile),
            deliberation_strategy = COALESCE($6, deliberation_strategy),
            max_rounds = COALESCE($7, max_rounds),
            voting_strategy = COALESCE($8, voting_strategy)
         WHERE id = $1 AND NOT is_builtin RETURNING *",
    )
    .bind(id)
    .bind(changes.name)
    .bind(changes.description)
    .bind(changes.members)
    .bind(changes.facilitator_profile)
    .bind(changes.deliberation_strategy)
    .bind(changes.max_rounds)
    .bind(changes.voting_strategy)
    .fetch_optional(pool)
    .await
}

/// As [`delete_swarm_template`].
pub async fn delete_council_template(
    pool: &PgPool,
    id: &str,
) -> Result<Option<Vec<String>>, sqlx::Error> {
    let mut tx = pool.begin().await?;
    let found = sqlx::query_scalar::<_, String>(
        "SELECT id FROM agents.council_templates WHERE id = $1 AND NOT is_builtin FOR UPDATE",
    )
    .bind(id)
    .fetch_optional(&mut *tx)
    .await?;
    if found.is_none() {
        return Ok(None);
    }
    let active = sqlx::query_scalar(
        "SELECT id FROM agents.council_runs
         WHERE template_id = $1 AND status IN ('pending', 'running')",
    )
    .bind(id)
    .fetch_all(&mut *tx)
    .await?;
    sqlx::query("DELETE FROM agents.council_runs WHERE template_id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM agents.council_templates WHERE id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Some(active))
}

/// A page of the runs, newest first, and how many match in all.
pub async fn list_council_runs(
    pool: &PgPool,
    status: Option<&str>,
    limit: i64,
    offset: i64,
) -> Result<(Vec<CouncilRunRow>, i64), sqlx::Error> {
    let rows = sqlx::query_as::<_, CouncilRunRow>(
        "SELECT * FROM agents.council_runs WHERE $1::text IS NULL OR status = $1
         ORDER BY created_at DESC LIMIT $2 OFFSET $3",
    )
    .bind(status)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    let total = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM agents.council_runs WHERE $1::text IS NULL OR status = $1",
    )
    .bind(status)
    .fetch_one(pool)
    .await?;
    Ok((rows, total))
}

pub async fn get_council_run(
    pool: &PgPool,
    id: &str,
) -> Result<Option<CouncilRunRow>, sqlx::Error> {
    sqlx::query_as::<_, CouncilRunRow>("SELECT * FROM agents.council_runs WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

/// What the members of a run said, round by round.
pub async fn list_council_positions(
    pool: &PgPool,
    run_id: &str,
) -> Result<Vec<CouncilPositionRow>, sqlx::Error> {
    sqlx::query_as::<_, CouncilPositionRow>(
        "SELECT * FROM agents.council_positions WHERE council_run_id = $1
         ORDER BY round, created_at, id",
    )
    .bind(run_id)
    .fetch_all(pool)
    .await
}

pub async fn create_council_run(
    pool: &PgPool,
    template: &CouncilTemplateRow,
    topic: &str,
    context: Option<&str>,
    token_budget: i32,
    max_rounds: i32,
) -> Result<CouncilRunRow, sqlx::Error> {
    sqlx::query_as::<_, CouncilRunRow>(
        "INSERT INTO agents.council_runs (id, template_id, template_name, deliberation_strategy, topic, context, token_budget, max_rounds, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *",
    )
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(&template.id)
    .bind(&template.name)
    .bind(&template.deliberation_strategy)
    .bind(topic)
    .bind(context)
    .bind(token_budget)
    .bind(max_rounds)
    .bind(now_ms())
    .fetch_one(pool)
    .await
}

/// `false` when the run is not pending any more.
pub async fn start_council_run(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query(
        "UPDATE agents.council_runs SET status = 'running', started_at = $2
         WHERE id = $1 AND status = 'pending'",
    )
    .bind(id)
    .bind(now_ms())
    .execute(pool)
    .await?;
    Ok(result.rows_affected() > 0)
}

/// Record what the members said in a round, and that the round is complete.
pub async fn finish_council_round(
    pool: &PgPool,
    run_id: &str,
    round: i32,
    positions: &[CouncilPositionRow],
) -> Result<(), sqlx::Error> {
    let mut tx = pool.begin().await?;
    for p in positions {
        sqlx::query(
            "INSERT INTO agents.council_positions (id, council_run_id, member_role, profile_name, round, position, confidence, key_points, agreements, disagreements, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)",
        )
        .bind(&p.id)
        .bind(&p.council_run_id)
        .bind(&p.member_role)
        .bind(&p.profile_name)
        .bind(p.round)
        .bind(&p.position)
        .bind(p.confidence)
        .bind(&p.key_points)
        .bind(&p.agreements)
        .bind(&p.disagreements)
        .bind(p.created_at)
        .execute(&mut *tx)
        .await?;
    }
    sqlx::query("UPDATE agents.council_runs SET completed_rounds = $2 WHERE id = $1")
        .bind(run_id)
        .bind(round)
        .execute(&mut *tx)
        .await?;
    tx.commit().await
}

/// What a council came to.
#[derive(Debug)]
pub struct CouncilDecision {
    pub decision: String,
    /// `full`, `majority` or `split`.
    pub consensus: &'static str,
    pub dissents: Vec<String>,
    pub reasoning: String,
    pub confidence: f64,
}

/// Record how a run ended. One that is over already stays as it is.
pub async fn finish_council_run(
    pool: &PgPool,
    id: &str,
    ended: &Result<CouncilDecision, String>,
    tokens_used: i32,
) -> Result<(), sqlx::Error> {
    let (status, decision) = match ended {
        Ok(done) => ("completed", done.decision.clone()),
        Err(e) => ("failed", format!("Error: {e}")),
    };
    let done = ended.as_ref().ok();
    sqlx::query(
        "UPDATE agents.council_runs SET status = $2, decision = $3, consensus = $4,
                dissents = $5, reasoning = $6, confidence = $7, tokens_used = $8,
                completed_at = $9
         WHERE id = $1 AND status IN ('pending', 'running')",
    )
    .bind(id)
    .bind(status)
    .bind(decision)
    .bind(done.map(|d| d.consensus))
    .bind(done.map(|d| serde_json::json!(d.dissents)))
    .bind(done.map(|d| d.reasoning.as_str()))
    .bind(done.map(|d| d.confidence))
    .bind(tokens_used)
    .bind(now_ms())
    .execute(pool)
    .await?;
    Ok(())
}

/// `false` when there is no such run or it is over.
pub async fn cancel_council_run(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query(
        "UPDATE agents.council_runs SET status = 'cancelled', completed_at = $2
         WHERE id = $1 AND status IN ('pending', 'running')",
    )
    .bind(id)
    .bind(now_ms())
    .execute(pool)
    .await?;
    Ok(result.rows_affected() > 0)
}

// ── Teams ──────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct TeamRow {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub members: serde_json::Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub coordinator_profile_name: Option<String>,
    pub is_builtin: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct TeamRunRow {
    pub id: String,
    pub team_id: String,
    pub team_name: String,
    pub task: String,
    pub status: String,
    pub result: Option<String>,
    pub error: Option<String>,
    pub coordinator_reasoning: Option<String>,
    pub assigned_members: serde_json::Value,
    pub token_budget: i32,
    pub tokens_used: i32,
    pub created_at: i64,
    pub started_at: Option<i64>,
    pub completed_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub initiated_by: Option<String>,
}

/// A page of the teams, oldest first, and how many there are.
pub async fn list_teams(
    pool: &PgPool,
    limit: i64,
    offset: i64,
) -> Result<(Vec<TeamRow>, i64), sqlx::Error> {
    let rows = sqlx::query_as::<_, TeamRow>(
        "SELECT * FROM agents.teams ORDER BY created_at ASC, name ASC LIMIT $1 OFFSET $2",
    )
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    let total = sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM agents.teams")
        .fetch_one(pool)
        .await?;
    Ok((rows, total))
}

pub async fn get_team(pool: &PgPool, id: &str) -> Result<Option<TeamRow>, sqlx::Error> {
    sqlx::query_as::<_, TeamRow>("SELECT * FROM agents.teams WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

pub async fn create_team(
    pool: &PgPool,
    name: &str,
    description: Option<&str>,
    members: &serde_json::Value,
    coordinator_profile_name: Option<&str>,
) -> Result<TeamRow, sqlx::Error> {
    sqlx::query_as::<_, TeamRow>(
        "INSERT INTO agents.teams (id, name, description, members, coordinator_profile_name, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $6) RETURNING *",
    )
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(name)
    .bind(description)
    .bind(members)
    .bind(coordinator_profile_name)
    .bind(now_ms())
    .fetch_one(pool)
    .await
}

/// Change the given fields of a team that is not built in;
/// `coordinator_profile_name` tells "leave it" (`None`) from "clear it"
/// (`Some(None)`).
pub async fn update_team(
    pool: &PgPool,
    id: &str,
    name: Option<&str>,
    description: Option<&str>,
    members: Option<&serde_json::Value>,
    coordinator_profile_name: Option<Option<&str>>,
) -> Result<Option<TeamRow>, sqlx::Error> {
    sqlx::query_as::<_, TeamRow>(
        "UPDATE agents.teams SET
            name = COALESCE($2, name),
            description = COALESCE($3, description),
            members = COALESCE($4, members),
            coordinator_profile_name = CASE WHEN $5 THEN $6 ELSE coordinator_profile_name END,
            updated_at = $7
         WHERE id = $1 AND NOT is_builtin RETURNING *",
    )
    .bind(id)
    .bind(name)
    .bind(description)
    .bind(members)
    .bind(coordinator_profile_name.is_some())
    .bind(coordinator_profile_name.flatten())
    .bind(now_ms())
    .fetch_optional(pool)
    .await
}

/// Delete a team that is not built in; its runs go with it. Returns the runs
/// that were still in progress, or `None` when there is no such team.
pub async fn delete_team(pool: &PgPool, id: &str) -> Result<Option<Vec<String>>, sqlx::Error> {
    let mut tx = pool.begin().await?;
    // Locked, so that no run starts after the active ones were looked up.
    let found = sqlx::query_scalar::<_, String>(
        "SELECT id FROM agents.teams WHERE id = $1 AND NOT is_builtin FOR UPDATE",
    )
    .bind(id)
    .fetch_optional(&mut *tx)
    .await?;
    if found.is_none() {
        return Ok(None);
    }
    let active = sqlx::query_scalar(
        "SELECT id FROM agents.team_runs
         WHERE team_id = $1 AND status IN ('pending', 'running')",
    )
    .bind(id)
    .fetch_all(&mut *tx)
    .await?;
    sqlx::query("DELETE FROM agents.teams WHERE id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Some(active))
}

/// A page of a team's runs, newest first, and how many there are.
pub async fn list_team_runs(
    pool: &PgPool,
    team_id: &str,
    limit: i64,
    offset: i64,
) -> Result<(Vec<TeamRunRow>, i64), sqlx::Error> {
    let rows = sqlx::query_as::<_, TeamRunRow>(
        "SELECT * FROM agents.team_runs WHERE team_id = $1
         ORDER BY created_at DESC LIMIT $2 OFFSET $3",
    )
    .bind(team_id)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    let total =
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM agents.team_runs WHERE team_id = $1")
            .bind(team_id)
            .fetch_one(pool)
            .await?;
    Ok((rows, total))
}

pub async fn get_team_run(pool: &PgPool, id: &str) -> Result<Option<TeamRunRow>, sqlx::Error> {
    sqlx::query_as::<_, TeamRunRow>("SELECT * FROM agents.team_runs WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

pub async fn create_team_run(
    pool: &PgPool,
    team: &TeamRow,
    task: &str,
    token_budget: i32,
) -> Result<TeamRunRow, sqlx::Error> {
    sqlx::query_as::<_, TeamRunRow>(
        "INSERT INTO agents.team_runs (id, team_id, team_name, task, status, token_budget, created_at, initiated_by)
         VALUES ($1, $2, $3, $4, 'pending', $5, $6, 'api') RETURNING *",
    )
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(&team.id)
    .bind(&team.name)
    .bind(task)
    .bind(token_budget)
    .bind(now_ms())
    .fetch_one(pool)
    .await
}

/// `false` when the run is not pending any more.
pub async fn start_team_run(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query(
        "UPDATE agents.team_runs SET status = 'running', started_at = $2
         WHERE id = $1 AND status = 'pending'",
    )
    .bind(id)
    .bind(now_ms())
    .execute(pool)
    .await?;
    Ok(result.rows_affected() > 0)
}

/// Record whom the coordinator gave the task to, and why.
pub async fn assign_team_run(
    pool: &PgPool,
    id: &str,
    profiles: &[String],
    reasoning: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE agents.team_runs SET assigned_members = $2, coordinator_reasoning = $3
         WHERE id = $1",
    )
    .bind(id)
    .bind(serde_json::json!(profiles))
    .bind(reasoning)
    .execute(pool)
    .await?;
    Ok(())
}

/// Record how a run ended. One that is over already stays as it is.
pub async fn finish_team_run(
    pool: &PgPool,
    id: &str,
    ended: &Result<String, String>,
    tokens_used: i32,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE agents.team_runs SET status = $2, result = $3, error = $4, tokens_used = $5,
                completed_at = $6
         WHERE id = $1 AND status IN ('pending', 'running')",
    )
    .bind(id)
    .bind(status_of(ended))
    .bind(ended.as_ref().ok())
    .bind(ended.as_ref().err())
    .bind(tokens_used)
    .bind(now_ms())
    .execute(pool)
    .await?;
    Ok(())
}

// ── Profile Skills ─────────────────────────────────────────────────────────

/// The catalog skills given to an agent profile, in the order they were added.
pub async fn profile_skills(
    pool: &PgPool,
    profile_id: &str,
) -> Result<Vec<MarketplaceSkillRow>, sqlx::Error> {
    sqlx::query_as::<_, MarketplaceSkillRow>(
        "SELECT s.* FROM agents.profile_skills ps
         JOIN marketplace.skills s ON s.id = ps.skill_id
         WHERE ps.profile_id = $1 ORDER BY ps.installed_at, s.id",
    )
    .bind(profile_id)
    .fetch_all(pool)
    .await
}

/// Give a profile a catalog skill; one it already has is left as it is.
pub async fn add_profile_skill(
    pool: &PgPool,
    profile_id: &str,
    skill_id: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO agents.profile_skills (profile_id, skill_id) VALUES ($1, $2)
         ON CONFLICT (profile_id, skill_id) DO NOTHING",
    )
    .bind(profile_id)
    .bind(skill_id)
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn remove_profile_skill(
    pool: &PgPool,
    profile_id: &str,
    skill_id: &str,
) -> Result<bool, sqlx::Error> {
    let result =
        sqlx::query("DELETE FROM agents.profile_skills WHERE profile_id = $1 AND skill_id = $2")
            .bind(profile_id)
            .bind(skill_id)
            .execute(pool)
            .await?;
    Ok(result.rows_affected() > 0)
}
