//! AI provider accounts (`ai.provider_accounts`) and what each has cost
//! (`ai.account_cost_records`), as the TS `ProviderAccountStorage`.

use serde::Serialize;
use sqlx::PgPool;

/// One account. `secret_name` names the stored key; the key is never here.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ProviderAccountRow {
    pub id: String,
    pub provider: String,
    pub label: String,
    pub secret_name: String,
    pub is_default: bool,
    pub account_info: Option<serde_json::Value>,
    pub status: String,
    /// Unix milliseconds, as the two below.
    pub last_validated_at: Option<i64>,
    pub base_url: Option<String>,
    pub tenant_id: Option<String>,
    pub created_by: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

macro_rules! account_columns {
    () => {
        "id, provider, label, secret_name, is_default, account_info, status,
         (EXTRACT(EPOCH FROM last_validated_at) * 1000)::bigint AS last_validated_at,
         base_url, tenant_id, created_by,
         (EXTRACT(EPOCH FROM created_at) * 1000)::bigint AS created_at,
         (EXTRACT(EPOCH FROM updated_at) * 1000)::bigint AS updated_at"
    };
}

pub async fn list_accounts(
    pool: &PgPool,
    provider: Option<&str>,
) -> Result<Vec<ProviderAccountRow>, sqlx::Error> {
    sqlx::query_as::<_, ProviderAccountRow>(concat!(
        "SELECT ",
        account_columns!(),
        " FROM ai.provider_accounts WHERE $1::text IS NULL OR provider = $1
         ORDER BY provider, label LIMIT 1000"
    ))
    .bind(provider)
    .fetch_all(pool)
    .await
}

pub async fn get_account(
    pool: &PgPool,
    id: &str,
) -> Result<Option<ProviderAccountRow>, sqlx::Error> {
    sqlx::query_as::<_, ProviderAccountRow>(concat!(
        "SELECT ",
        account_columns!(),
        " FROM ai.provider_accounts WHERE id = $1"
    ))
    .bind(id)
    .fetch_optional(pool)
    .await
}

/// `base_url`: `None` leaves it, `Some(None)` clears it.
pub async fn update_account(
    pool: &PgPool,
    id: &str,
    label: Option<&str>,
    base_url: Option<Option<&str>>,
    status: Option<&str>,
) -> Result<Option<ProviderAccountRow>, sqlx::Error> {
    sqlx::query_as::<_, ProviderAccountRow>(concat!(
        "UPDATE ai.provider_accounts
         SET label = COALESCE($2, label), base_url = CASE WHEN $3 THEN $4 ELSE base_url END,
             status = COALESCE($5, status), updated_at = now()
         WHERE id = $1 RETURNING ",
        account_columns!()
    ))
    .bind(id)
    .bind(label)
    .bind(base_url.is_some())
    .bind(base_url.flatten())
    .bind(status)
    .fetch_optional(pool)
    .await
}

pub async fn delete_account(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM ai.provider_accounts WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}

/// Make this the account its provider uses, in place of the one that was.
pub async fn set_default(
    pool: &PgPool,
    id: &str,
) -> Result<Option<ProviderAccountRow>, sqlx::Error> {
    let mut tx = pool.begin().await?;
    // Before the new one: at most one default per provider and tenant.
    sqlx::query(
        "UPDATE ai.provider_accounts a SET is_default = false, updated_at = now()
         FROM ai.provider_accounts chosen
         WHERE chosen.id = $1 AND a.id <> $1 AND a.is_default AND a.provider = chosen.provider
           AND a.tenant_id IS NOT DISTINCT FROM chosen.tenant_id",
    )
    .bind(id)
    .execute(&mut *tx)
    .await?;
    let row = sqlx::query_as::<_, ProviderAccountRow>(concat!(
        "UPDATE ai.provider_accounts SET is_default = true, updated_at = now()
         WHERE id = $1 RETURNING ",
        account_columns!()
    ))
    .bind(id)
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(row)
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct AccountCost {
    pub account_id: String,
    pub provider: String,
    pub label: String,
    pub total_cost_usd: f64,
    pub total_input_tokens: i64,
    pub total_output_tokens: i64,
    pub total_requests: i64,
}

/// What each account cost, dearest first. `from` and `to` are Unix
/// milliseconds.
pub async fn cost_summary(
    pool: &PgPool,
    from: Option<i64>,
    to: Option<i64>,
    account_id: Option<&str>,
) -> Result<Vec<AccountCost>, sqlx::Error> {
    sqlx::query_as::<_, AccountCost>(
        "SELECT r.account_id, a.provider, a.label,
                SUM(r.cost_usd)::float8 AS total_cost_usd,
                SUM(r.input_tokens)::bigint AS total_input_tokens,
                SUM(r.output_tokens)::bigint AS total_output_tokens,
                COUNT(*) AS total_requests
         FROM ai.account_cost_records r JOIN ai.provider_accounts a ON a.id = r.account_id
         WHERE ($1::bigint IS NULL OR r.recorded_at >= to_timestamp($1 / 1000.0))
           AND ($2::bigint IS NULL OR r.recorded_at <= to_timestamp($2 / 1000.0))
           AND ($3::text IS NULL OR r.account_id = $3)
         GROUP BY r.account_id, a.provider, a.label
         ORDER BY SUM(r.cost_usd) DESC",
    )
    .bind(from)
    .bind(to)
    .bind(account_id)
    .fetch_all(pool)
    .await
}
