//! Agent evaluation storage (TS `EvalStore`): scenarios, the suites that
//! group them, and the results of past suite runs.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sqlx::PgPool;
use sqlx::types::Json;

// ── Scenarios ───────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioRow {
    pub id: String,
    pub name: String,
    pub description: String,
    pub category: String,
    pub tags: Value,
    pub input: String,
    pub conversation_history: Value,
    pub expected_tool_calls: Value,
    pub ordered_tool_calls: bool,
    pub forbidden_tool_calls: Value,
    pub output_assertions: Value,
    pub max_tokens: Option<i32>,
    pub max_duration_ms: i32,
    pub personality_id: Option<String>,
    pub skill_ids: Value,
    pub model: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TurnRole {
    User,
    Assistant,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct HistoryTurn {
    pub role: TurnRole,
    pub content: String,
}

fn yes() -> bool {
    true
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ExpectedToolCall {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub args: Option<Map<String, Value>>,
    #[serde(default = "yes")]
    pub required: bool,
}

fn default_similarity() -> f64 {
    0.8
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum OutputAssertion {
    Exact {
        value: String,
    },
    Regex {
        pattern: String,
    },
    Semantic {
        value: String,
        #[serde(default = "default_similarity")]
        threshold: f64,
    },
    Contains {
        value: String,
        #[serde(default)]
        case_sensitive: bool,
    },
    NotContains {
        value: String,
        #[serde(default)]
        case_sensitive: bool,
    },
}

/// A scenario to create, or the fields of one to change. `Some(None)` clears
/// a field that can be empty.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ScenarioInput {
    pub id: Option<String>,
    pub name: Option<String>,
    pub description: Option<String>,
    pub category: Option<String>,
    pub tags: Option<Vec<String>>,
    pub input: Option<String>,
    pub conversation_history: Option<Vec<HistoryTurn>>,
    pub expected_tool_calls: Option<Vec<ExpectedToolCall>>,
    pub ordered_tool_calls: Option<bool>,
    pub forbidden_tool_calls: Option<Vec<String>>,
    pub output_assertions: Option<Vec<OutputAssertion>>,
    #[serde(deserialize_with = "super::explicit_null")]
    pub max_tokens: Option<Option<i32>>,
    pub max_duration_ms: Option<i32>,
    #[serde(deserialize_with = "super::explicit_null")]
    pub personality_id: Option<Option<String>>,
    pub skill_ids: Option<Vec<String>>,
    #[serde(deserialize_with = "super::explicit_null")]
    pub model: Option<Option<String>>,
}

pub async fn create_scenario(
    pool: &PgPool,
    tenant_id: &str,
    new: &ScenarioInput,
) -> Result<ScenarioRow, sqlx::Error> {
    sqlx::query_as::<_, ScenarioRow>(
        "INSERT INTO eval.scenarios
           (id, tenant_id, name, input, description, category, tags, conversation_history,
            expected_tool_calls, ordered_tool_calls, forbidden_tool_calls, output_assertions,
            max_tokens, max_duration_ms, personality_id, skill_ids, model)
         VALUES ($1, $2, $3, $4, COALESCE($5, ''), COALESCE($6, 'general'),
                 COALESCE($7, '[]'::jsonb), COALESCE($8, '[]'::jsonb), COALESCE($9, '[]'::jsonb),
                 COALESCE($10, false), COALESCE($11, '[]'::jsonb), COALESCE($12, '[]'::jsonb),
                 $13, COALESCE($14, 60000), $15, COALESCE($16, '[]'::jsonb), $17)
         RETURNING *",
    )
    .bind(&new.id)
    .bind(tenant_id)
    .bind(&new.name)
    .bind(&new.input)
    .bind(&new.description)
    .bind(&new.category)
    .bind(new.tags.as_ref().map(Json))
    .bind(new.conversation_history.as_ref().map(Json))
    .bind(new.expected_tool_calls.as_ref().map(Json))
    .bind(new.ordered_tool_calls)
    .bind(new.forbidden_tool_calls.as_ref().map(Json))
    .bind(new.output_assertions.as_ref().map(Json))
    .bind(new.max_tokens.flatten())
    .bind(new.max_duration_ms)
    .bind(new.personality_id.as_ref().and_then(Option::as_ref))
    .bind(new.skill_ids.as_ref().map(Json))
    .bind(new.model.as_ref().and_then(Option::as_ref))
    .fetch_one(pool)
    .await
}

/// Change the given fields; the id never changes.
pub async fn update_scenario(
    pool: &PgPool,
    tenant_id: &str,
    id: &str,
    patch: &ScenarioInput,
) -> Result<Option<ScenarioRow>, sqlx::Error> {
    sqlx::query_as::<_, ScenarioRow>(
        "UPDATE eval.scenarios SET
           name = COALESCE($3, name),
           input = COALESCE($4, input),
           description = COALESCE($5, description),
           category = COALESCE($6, category),
           tags = COALESCE($7, tags),
           conversation_history = COALESCE($8, conversation_history),
           expected_tool_calls = COALESCE($9, expected_tool_calls),
           ordered_tool_calls = COALESCE($10, ordered_tool_calls),
           forbidden_tool_calls = COALESCE($11, forbidden_tool_calls),
           output_assertions = COALESCE($12, output_assertions),
           max_tokens = CASE WHEN $13 THEN $14 ELSE max_tokens END,
           max_duration_ms = COALESCE($15, max_duration_ms),
           personality_id = CASE WHEN $16 THEN $17 ELSE personality_id END,
           skill_ids = COALESCE($18, skill_ids),
           model = CASE WHEN $19 THEN $20 ELSE model END,
           updated_at = $21
         WHERE id = $1 AND tenant_id = $2 RETURNING *",
    )
    .bind(id)
    .bind(tenant_id)
    .bind(&patch.name)
    .bind(&patch.input)
    .bind(&patch.description)
    .bind(&patch.category)
    .bind(patch.tags.as_ref().map(Json))
    .bind(patch.conversation_history.as_ref().map(Json))
    .bind(patch.expected_tool_calls.as_ref().map(Json))
    .bind(patch.ordered_tool_calls)
    .bind(patch.forbidden_tool_calls.as_ref().map(Json))
    .bind(patch.output_assertions.as_ref().map(Json))
    .bind(patch.max_tokens.is_some())
    .bind(patch.max_tokens.flatten())
    .bind(patch.max_duration_ms)
    .bind(patch.personality_id.is_some())
    .bind(patch.personality_id.as_ref().and_then(Option::as_ref))
    .bind(patch.skill_ids.as_ref().map(Json))
    .bind(patch.model.is_some())
    .bind(patch.model.as_ref().and_then(Option::as_ref))
    .bind(chrono::Utc::now().timestamp_millis())
    .fetch_optional(pool)
    .await
}

/// Newest first, and how many there are in all.
pub async fn list_scenarios(
    pool: &PgPool,
    tenant_id: &str,
    category: Option<&str>,
    limit: i64,
    offset: i64,
) -> Result<(Vec<ScenarioRow>, i64), sqlx::Error> {
    let total = sqlx::query_scalar(
        "SELECT COUNT(*) FROM eval.scenarios
         WHERE tenant_id = $1 AND ($2::text IS NULL OR category = $2)",
    )
    .bind(tenant_id)
    .bind(category)
    .fetch_one(pool)
    .await?;
    let rows = sqlx::query_as::<_, ScenarioRow>(
        "SELECT * FROM eval.scenarios
         WHERE tenant_id = $1 AND ($2::text IS NULL OR category = $2)
         ORDER BY created_at DESC, id LIMIT $3 OFFSET $4",
    )
    .bind(tenant_id)
    .bind(category)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

pub async fn get_scenario(
    pool: &PgPool,
    tenant_id: &str,
    id: &str,
) -> Result<Option<ScenarioRow>, sqlx::Error> {
    sqlx::query_as::<_, ScenarioRow>(
        "SELECT * FROM eval.scenarios WHERE id = $1 AND tenant_id = $2",
    )
    .bind(id)
    .bind(tenant_id)
    .fetch_optional(pool)
    .await
}

pub async fn delete_scenario(
    pool: &PgPool,
    tenant_id: &str,
    id: &str,
) -> Result<bool, sqlx::Error> {
    let deleted = sqlx::query("DELETE FROM eval.scenarios WHERE id = $1 AND tenant_id = $2")
        .bind(id)
        .bind(tenant_id)
        .execute(pool)
        .await?;
    Ok(deleted.rows_affected() > 0)
}

// ── Suites ──────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct SuiteRow {
    pub id: String,
    pub name: String,
    pub description: String,
    pub scenario_ids: Value,
    pub max_cost_usd: Option<f64>,
    pub concurrency: i32,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewSuite {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub scenario_ids: Vec<String>,
    pub max_cost_usd: Option<f64>,
    pub concurrency: Option<i32>,
}

pub async fn create_suite(
    pool: &PgPool,
    tenant_id: &str,
    new: &NewSuite,
) -> Result<SuiteRow, sqlx::Error> {
    sqlx::query_as::<_, SuiteRow>(
        "INSERT INTO eval.suites
           (id, tenant_id, name, description, scenario_ids, max_cost_usd, concurrency)
         VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7, 1)) RETURNING *",
    )
    .bind(&new.id)
    .bind(tenant_id)
    .bind(&new.name)
    .bind(&new.description)
    .bind(Json(&new.scenario_ids))
    .bind(new.max_cost_usd)
    .bind(new.concurrency)
    .fetch_one(pool)
    .await
}

/// Newest first, and how many there are in all.
pub async fn list_suites(
    pool: &PgPool,
    tenant_id: &str,
    limit: i64,
    offset: i64,
) -> Result<(Vec<SuiteRow>, i64), sqlx::Error> {
    let total = sqlx::query_scalar("SELECT COUNT(*) FROM eval.suites WHERE tenant_id = $1")
        .bind(tenant_id)
        .fetch_one(pool)
        .await?;
    let rows = sqlx::query_as::<_, SuiteRow>(
        "SELECT * FROM eval.suites WHERE tenant_id = $1
         ORDER BY created_at DESC, id LIMIT $2 OFFSET $3",
    )
    .bind(tenant_id)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

pub async fn get_suite(
    pool: &PgPool,
    tenant_id: &str,
    id: &str,
) -> Result<Option<SuiteRow>, sqlx::Error> {
    sqlx::query_as::<_, SuiteRow>("SELECT * FROM eval.suites WHERE id = $1 AND tenant_id = $2")
        .bind(id)
        .bind(tenant_id)
        .fetch_optional(pool)
        .await
}

/// Its runs go with it (ON DELETE CASCADE).
pub async fn delete_suite(pool: &PgPool, tenant_id: &str, id: &str) -> Result<bool, sqlx::Error> {
    let deleted = sqlx::query("DELETE FROM eval.suites WHERE id = $1 AND tenant_id = $2")
        .bind(id)
        .bind(tenant_id)
        .execute(pool)
        .await?;
    Ok(deleted.rows_affected() > 0)
}

// ── Past runs ───────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct SuiteRunRow {
    pub id: String,
    pub suite_id: String,
    pub suite_name: String,
    pub passed: bool,
    /// Empty in a list; `get_suite_run` fills it.
    #[sqlx(skip)]
    pub results: Vec<ScenarioRunRow>,
    pub total_scenarios: i32,
    pub passed_count: i32,
    pub failed_count: i32,
    pub error_count: i32,
    pub total_duration_ms: i32,
    pub total_tokens: i32,
    pub total_cost_usd: f64,
    pub started_at: i64,
    pub completed_at: i64,
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioRunRow {
    pub scenario_id: String,
    pub scenario_name: String,
    pub passed: bool,
    pub status: String,
    pub output: String,
    pub assertion_results: Value,
    pub tool_calls: Value,
    pub tool_call_errors: Value,
    #[serde(rename = "forbiddenToolCallViolations")]
    pub forbidden_violations: Value,
    pub input_tokens: i32,
    pub output_tokens: i32,
    pub total_tokens: i32,
    pub cost_usd: f64,
    pub duration_ms: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub personality_id: Option<String>,
}

/// Latest first, without the scenario results, and how many there are in all.
pub async fn list_suite_runs(
    pool: &PgPool,
    tenant_id: &str,
    suite_id: Option<&str>,
    limit: i64,
    offset: i64,
) -> Result<(Vec<SuiteRunRow>, i64), sqlx::Error> {
    let total = sqlx::query_scalar(
        "SELECT COUNT(*) FROM eval.suite_runs
         WHERE tenant_id = $1 AND ($2::text IS NULL OR suite_id = $2)",
    )
    .bind(tenant_id)
    .bind(suite_id)
    .fetch_one(pool)
    .await?;
    let rows = sqlx::query_as::<_, SuiteRunRow>(
        "SELECT * FROM eval.suite_runs
         WHERE tenant_id = $1 AND ($2::text IS NULL OR suite_id = $2)
         ORDER BY started_at DESC, id LIMIT $3 OFFSET $4",
    )
    .bind(tenant_id)
    .bind(suite_id)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

pub async fn get_suite_run(
    pool: &PgPool,
    tenant_id: &str,
    id: &str,
) -> Result<Option<SuiteRunRow>, sqlx::Error> {
    let run = sqlx::query_as::<_, SuiteRunRow>(
        "SELECT * FROM eval.suite_runs WHERE id = $1 AND tenant_id = $2",
    )
    .bind(id)
    .bind(tenant_id)
    .fetch_optional(pool)
    .await?;
    let Some(mut run) = run else {
        return Ok(None);
    };
    run.results = sqlx::query_as::<_, ScenarioRunRow>(
        "SELECT * FROM eval.scenario_runs WHERE suite_run_id = $1 ORDER BY created_at, id",
    )
    .bind(id)
    .fetch_all(pool)
    .await?;
    Ok(Some(run))
}
