//! The model chosen on the dashboard, kept in `system_preferences` under the
//! keys of the TS gateway, and what the calls of the models used and cost.

use sqlx::PgPool;

const PROVIDER: &str = "model.provider";
const MODEL: &str = "model.model";
const LOCAL_FIRST: &str = "model.localFirst";

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

/// Provider and model, `None` unless both are stored.
pub async fn get_default_model(pool: &PgPool) -> Result<Option<(String, String)>, sqlx::Error> {
    sqlx::query_as(
        "SELECT p.value, m.value FROM system_preferences p, system_preferences m
         WHERE p.key = $1 AND m.key = $2",
    )
    .bind(PROVIDER)
    .bind(MODEL)
    .fetch_optional(pool)
    .await
}

pub async fn set_default_model(
    pool: &PgPool,
    provider: &str,
    model: &str,
) -> Result<(), sqlx::Error> {
    set(pool, &[(PROVIDER, provider), (MODEL, model)]).await
}

pub async fn clear_default_model(pool: &PgPool) -> Result<(), sqlx::Error> {
    sqlx::query("DELETE FROM system_preferences WHERE key IN ($1, $2)")
        .bind(PROVIDER)
        .bind(MODEL)
        .execute(pool)
        .await?;
    Ok(())
}

/// Whether local models are preferred; off until switched on.
pub async fn get_local_first(pool: &PgPool) -> Result<bool, sqlx::Error> {
    let value: Option<String> =
        sqlx::query_scalar("SELECT value FROM system_preferences WHERE key = $1")
            .bind(LOCAL_FIRST)
            .fetch_optional(pool)
            .await?;
    Ok(value.as_deref() == Some("true"))
}

pub async fn set_local_first(pool: &PgPool, on: bool) -> Result<(), sqlx::Error> {
    set(pool, &[(LOCAL_FIRST, if on { "true" } else { "false" })]).await
}

/// One statement, so provider and model never disagree.
async fn set(pool: &PgPool, preferences: &[(&str, &str)]) -> Result<(), sqlx::Error> {
    let (keys, values): (Vec<&str>, Vec<&str>) = preferences.iter().copied().unzip();
    sqlx::query(
        "INSERT INTO system_preferences (key, value, updated_at)
         SELECT key, value, $3 FROM unnest($1::text[], $2::text[]) AS p(key, value)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at",
    )
    .bind(&keys)
    .bind(&values)
    .bind(now_ms())
    .execute(pool)
    .await?;
    Ok(())
}

// --- Usage ---

/// A completed call of a model.
pub struct CallRecord {
    pub provider: &'static str,
    /// The environment variable that held the key.
    pub key_name: &'static str,
    pub model: String,
    /// The whole prompt; `cached_tokens` of it were read from the cache.
    pub input_tokens: i32,
    pub output_tokens: i32,
    pub cached_tokens: i32,
    pub total_tokens: i32,
    pub cost_usd: f64,
    pub personality_id: Option<String>,
    pub latency_ms: i32,
}

/// Record a call, and its cost under the provider account it belongs to: the
/// one stored with the name of the key in use, else the provider's default
/// account, else its only one.
pub async fn record_call(pool: &PgPool, call: &CallRecord) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO usage_records
             (provider, model, input_tokens, output_tokens, cached_tokens, total_tokens,
              cost_usd, recorded_at, personality_id, latency_ms)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
    )
    .bind(call.provider)
    .bind(&call.model)
    .bind(call.input_tokens)
    .bind(call.output_tokens)
    .bind(call.cached_tokens)
    .bind(call.total_tokens)
    .bind(call.cost_usd)
    .bind(now_ms())
    .bind(&call.personality_id)
    .bind(call.latency_ms)
    .execute(pool)
    .await?;
    sqlx::query(
        "INSERT INTO ai.account_cost_records
             (id, account_id, tenant_id, personality_id, model, input_tokens, output_tokens,
              total_tokens, cost_usd)
         SELECT $1, id, tenant_id, $4, $5, $6, $7, $8, $9::float8::numeric
         FROM (SELECT id, tenant_id, is_default, secret_name = $3 AS in_use,
                      COUNT(*) OVER () = 1 AS only_one
               FROM ai.provider_accounts WHERE provider = $2) account
         WHERE in_use OR is_default OR only_one
         ORDER BY in_use DESC, is_default DESC, id LIMIT 1",
    )
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(call.provider)
    .bind(call.key_name)
    .bind(&call.personality_id)
    .bind(&call.model)
    .bind(call.input_tokens)
    .bind(call.output_tokens)
    .bind(call.total_tokens)
    .bind(call.cost_usd)
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn record_failed_call(
    pool: &PgPool,
    provider: &str,
    model: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO usage_error_records (provider, model, recorded_at) VALUES ($1, $2, $3)",
    )
    .bind(provider)
    .bind(model)
    .bind(now_ms())
    .execute(pool)
    .await?;
    Ok(())
}

/// How long the calls stay on record, as in the TS gateway.
const USAGE_RETENTION_MS: i64 = 90 * 24 * 60 * 60 * 1000;

/// Forget the calls that are older than the statistics go back; how many.
pub async fn prune_usage(pool: &PgPool) -> Result<u64, sqlx::Error> {
    let before = now_ms() - USAGE_RETENTION_MS;
    let calls = sqlx::query("DELETE FROM usage_records WHERE recorded_at < $1")
        .bind(before)
        .execute(pool)
        .await?;
    let failures = sqlx::query("DELETE FROM usage_error_records WHERE recorded_at < $1")
        .bind(before)
        .execute(pool)
        .await?;
    Ok(calls.rows_affected() + failures.rows_affected())
}
