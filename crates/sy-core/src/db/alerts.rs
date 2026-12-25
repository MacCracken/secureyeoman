//! Alert storage — alert rules via PostgreSQL (`telemetry.alert_rules`).

use serde::{Deserialize, Serialize, Serializer};
use sqlx::PgPool;
use sqlx::types::Json;

/// A rule, serialized as the TS `AlertRule`.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct AlertRuleRow {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub metric_path: String,
    pub operator: String,
    #[serde(serialize_with = "as_decimal")]
    pub threshold: f32,
    pub channels: serde_json::Value,
    pub enabled: bool,
    pub cooldown_seconds: i32,
    pub last_fired_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// A `real` as the decimal it was written as: 0.9, not 0.8999999761581421.
fn as_decimal<S: Serializer>(value: &f32, s: S) -> Result<S::Ok, S::Error> {
    let shortest = value.to_string().parse().unwrap_or(f64::from(*value));
    s.serialize_f64(shortest)
}

/// Rules, oldest first, and the total.
pub async fn list_rules(
    pool: &PgPool,
    limit: i64,
    offset: i64,
) -> Result<(Vec<AlertRuleRow>, i64), sqlx::Error> {
    let rules = sqlx::query_as::<_, AlertRuleRow>(
        "SELECT * FROM telemetry.alert_rules ORDER BY created_at ASC, id ASC LIMIT $1 OFFSET $2",
    )
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    let total: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM telemetry.alert_rules")
        .fetch_one(pool)
        .await?;
    Ok((rules, total))
}

pub async fn get_rule(pool: &PgPool, id: &str) -> Result<Option<AlertRuleRow>, sqlx::Error> {
    sqlx::query_as::<_, AlertRuleRow>("SELECT * FROM telemetry.alert_rules WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

/// A partial update: absent fields keep their value.
#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AlertRulePatch {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metric_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub operator: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub threshold: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channels: Option<Vec<serde_json::Map<String, serde_json::Value>>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cooldown_seconds: Option<i32>,
}

/// Apply `patch`; `None` when there is no such rule.
pub async fn update_rule(
    pool: &PgPool,
    id: &str,
    patch: &AlertRulePatch,
) -> Result<Option<AlertRuleRow>, sqlx::Error> {
    sqlx::query_as::<_, AlertRuleRow>(
        "UPDATE telemetry.alert_rules SET
           name = COALESCE($2::jsonb->>'name', name),
           description = COALESCE($2->>'description', description),
           metric_path = COALESCE($2->>'metricPath', metric_path),
           operator = COALESCE($2->>'operator', operator),
           threshold = COALESCE(($2->>'threshold')::real, threshold),
           channels = COALESCE($2->'channels', channels),
           enabled = COALESCE(($2->>'enabled')::boolean, enabled),
           cooldown_seconds = COALESCE(($2->>'cooldownSeconds')::int, cooldown_seconds),
           updated_at = $3
         WHERE id = $1
         RETURNING *",
    )
    .bind(id)
    .bind(Json(patch))
    .bind(chrono::Utc::now().timestamp_millis())
    .fetch_optional(pool)
    .await
}

pub async fn delete_rule(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM telemetry.alert_rules WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}
