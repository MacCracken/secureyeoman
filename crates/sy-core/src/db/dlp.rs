//! Data loss prevention storage — the `dlp` schema: classified content, the
//! policies outbound content is checked against, what was sent where,
//! watermarks, and how long classifications are kept.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use sqlx::PgPool;
use sqlx::types::Json;

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

// ── Classifications ──────────────────────────────────────────────────────────

/// A classification as the TS `ClassificationRecord`.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ClassificationRow {
    pub id: String,
    pub content_id: String,
    pub content_type: String,
    /// `public`, `internal`, `confidential` or `restricted`.
    pub classification_level: String,
    /// What the engine made of it, whatever a user set since.
    pub auto_level: Option<String>,
    pub manual_override: Option<bool>,
    pub overridden_by: Option<String>,
    pub rules_triggered: Option<serde_json::Value>,
    pub classified_at: i64,
    pub tenant_id: String,
}

pub async fn record_classification(
    pool: &PgPool,
    content_id: &str,
    content_type: &str,
    level: &str,
    rules: &serde_json::Value,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO dlp.classifications
           (id, content_id, content_type, classification_level, auto_level, rules_triggered,
            classified_at)
         VALUES ($1, $2, $3, $4, $4, $5, $6)",
    )
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(content_id)
    .bind(content_type)
    .bind(level)
    .bind(rules)
    .bind(now_ms())
    .execute(pool)
    .await?;
    Ok(())
}

/// The latest classification of a piece of content.
pub async fn get_classification(
    pool: &PgPool,
    content_id: &str,
    content_type: &str,
) -> Result<Option<ClassificationRow>, sqlx::Error> {
    sqlx::query_as::<_, ClassificationRow>(
        "SELECT * FROM dlp.classifications WHERE content_id = $1 AND content_type = $2
         ORDER BY classified_at DESC, id DESC LIMIT 1",
    )
    .bind(content_id)
    .bind(content_type)
    .fetch_optional(pool)
    .await
}

/// Matching classifications, newest first, and how many match in all.
pub async fn list_classifications(
    pool: &PgPool,
    level: Option<&str>,
    content_type: Option<&str>,
    limit: i64,
    offset: i64,
) -> Result<(Vec<ClassificationRow>, i64), sqlx::Error> {
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM dlp.classifications
         WHERE ($1::text IS NULL OR classification_level = $1)
           AND ($2::text IS NULL OR content_type = $2)",
    )
    .bind(level)
    .bind(content_type)
    .fetch_one(pool)
    .await?;
    let rows = sqlx::query_as::<_, ClassificationRow>(
        "SELECT * FROM dlp.classifications
         WHERE ($1::text IS NULL OR classification_level = $1)
           AND ($2::text IS NULL OR content_type = $2)
         ORDER BY classified_at DESC, id DESC LIMIT $3 OFFSET $4",
    )
    .bind(level)
    .bind(content_type)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

/// Set a content's level by hand; false when it was never classified.
pub async fn override_classification(
    pool: &PgPool,
    content_id: &str,
    content_type: &str,
    level: &str,
    user_id: &str,
) -> Result<bool, sqlx::Error> {
    let result = sqlx::query(
        "UPDATE dlp.classifications
         SET classification_level = $3, manual_override = true, overridden_by = $4
         WHERE content_id = $1 AND content_type = $2",
    )
    .bind(content_id)
    .bind(content_type)
    .bind(level)
    .bind(user_id)
    .execute(pool)
    .await?;
    Ok(result.rows_affected() > 0)
}

// ── Policies ─────────────────────────────────────────────────────────────────

/// What a policy looks for: a `classification_level` or above, a `pii_type`,
/// a `keyword`, or a `pattern`.
#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Rule {
    #[serde(rename = "type")]
    pub kind: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct PolicyRow {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub enabled: Option<bool>,
    pub rules: Json<Vec<Rule>>,
    /// `block`, `warn` or `log`.
    pub action: String,
    /// Kept for clients: only `rules` decide, as in the TS gateway.
    pub classification_levels: Vec<String>,
    /// The destinations it covers, `email` for one.
    pub applies_to: Vec<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub tenant_id: String,
}

/// What a create or an update names; an update leaves the rest as it is.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PolicyFields {
    pub name: Option<String>,
    pub description: Option<String>,
    pub enabled: Option<bool>,
    pub rules: Option<Vec<Rule>>,
    pub action: Option<String>,
    pub classification_levels: Option<Vec<String>>,
    pub applies_to: Option<Vec<String>>,
}

/// Matching policies, newest first, and how many match in all.
pub async fn list_policies(
    pool: &PgPool,
    enabled: Option<bool>,
    destination: Option<&str>,
    limit: i64,
    offset: i64,
) -> Result<(Vec<PolicyRow>, i64), sqlx::Error> {
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM dlp.policies
         WHERE ($1::bool IS NULL OR enabled = $1) AND ($2::text IS NULL OR $2 = ANY(applies_to))",
    )
    .bind(enabled)
    .bind(destination)
    .fetch_one(pool)
    .await?;
    let rows = sqlx::query_as::<_, PolicyRow>(
        "SELECT * FROM dlp.policies
         WHERE ($1::bool IS NULL OR enabled = $1) AND ($2::text IS NULL OR $2 = ANY(applies_to))
         ORDER BY created_at DESC, id DESC LIMIT $3 OFFSET $4",
    )
    .bind(enabled)
    .bind(destination)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

/// Every enabled policy for a destination: a policy past some page limit must
/// not go unchecked.
pub async fn policies_for(pool: &PgPool, destination: &str) -> Result<Vec<PolicyRow>, sqlx::Error> {
    sqlx::query_as::<_, PolicyRow>(
        "SELECT * FROM dlp.policies WHERE enabled AND $1 = ANY(applies_to)
         ORDER BY created_at DESC, id DESC",
    )
    .bind(destination)
    .fetch_all(pool)
    .await
}

pub async fn get_policy(pool: &PgPool, id: &str) -> Result<Option<PolicyRow>, sqlx::Error> {
    sqlx::query_as::<_, PolicyRow>("SELECT * FROM dlp.policies WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

/// Returns the new policy's id.
pub async fn create_policy(pool: &PgPool, fields: &PolicyFields) -> Result<String, sqlx::Error> {
    sqlx::query_scalar(
        "INSERT INTO dlp.policies
           (id, name, description, enabled, rules, action, classification_levels, applies_to,
            created_at, updated_at)
         VALUES ($1, $2, $3, COALESCE($4, true), $5, $6,
                 COALESCE($7, '{confidential,restricted}'::text[]),
                 COALESCE($8, '{email,slack,webhook,api}'::text[]), $9, $9)
         RETURNING id",
    )
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(&fields.name)
    .bind(&fields.description)
    .bind(fields.enabled)
    .bind(fields.rules.as_ref().map(Json))
    .bind(&fields.action)
    .bind(&fields.classification_levels)
    .bind(&fields.applies_to)
    .bind(now_ms())
    .fetch_one(pool)
    .await
}

pub async fn update_policy(
    pool: &PgPool,
    id: &str,
    fields: &PolicyFields,
) -> Result<bool, sqlx::Error> {
    let result = sqlx::query(
        "UPDATE dlp.policies SET
           name = COALESCE($2, name), description = COALESCE($3, description),
           enabled = COALESCE($4, enabled), rules = COALESCE($5, rules),
           action = COALESCE($6, action),
           classification_levels = COALESCE($7, classification_levels),
           applies_to = COALESCE($8, applies_to), updated_at = $9
         WHERE id = $1",
    )
    .bind(id)
    .bind(&fields.name)
    .bind(&fields.description)
    .bind(fields.enabled)
    .bind(fields.rules.as_ref().map(Json))
    .bind(&fields.action)
    .bind(&fields.classification_levels)
    .bind(&fields.applies_to)
    .bind(now_ms())
    .execute(pool)
    .await?;
    Ok(result.rows_affected() > 0)
}

/// Deleting a policy disables it: the egress log refers to it.
pub async fn disable_policy(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result =
        sqlx::query("UPDATE dlp.policies SET enabled = false, updated_at = $2 WHERE id = $1")
            .bind(id)
            .bind(now_ms())
            .execute(pool)
            .await?;
    Ok(result.rows_affected() > 0)
}

// ── Egress ───────────────────────────────────────────────────────────────────

/// Content that was checked on its way out. Only its hash is kept.
pub struct EgressEvent<'a> {
    pub destination: &'a str,
    pub content_hash: &'a str,
    pub level: &'a str,
    pub bytes: i32,
    pub policy_id: Option<&'a str>,
    /// `allowed`, `blocked` or `warned`.
    pub action: &'a str,
    pub findings: &'a serde_json::Value,
    pub user_id: Option<&'a str>,
    pub personality_id: Option<&'a str>,
}

pub async fn record_egress(pool: &PgPool, event: &EgressEvent<'_>) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO dlp.egress_log
           (id, destination_type, content_hash, classification_level, bytes_sent, policy_id,
            action_taken, scan_findings, user_id, personality_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)",
    )
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(event.destination)
    .bind(event.content_hash)
    .bind(event.level)
    .bind(event.bytes)
    .bind(event.policy_id)
    .bind(event.action)
    .bind(event.findings)
    .bind(event.user_id)
    .bind(event.personality_id)
    .bind(now_ms())
    .execute(pool)
    .await?;
    Ok(())
}

/// How many events there were, by what.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct EgressStats {
    pub total_events: i64,
    pub by_destination: Json<BTreeMap<String, i64>>,
    pub by_action: Json<BTreeMap<String, i64>>,
    pub by_classification: Json<BTreeMap<String, i64>>,
}

/// The events between `from` and `to`, Unix ms.
pub async fn egress_stats(pool: &PgPool, from: i64, to: i64) -> Result<EgressStats, sqlx::Error> {
    sqlx::query_as::<_, EgressStats>(
        "WITH events AS (
           SELECT destination_type, action_taken,
                  COALESCE(classification_level, 'unclassified') AS level
           FROM dlp.egress_log WHERE created_at BETWEEN $1 AND $2)
         SELECT (SELECT COUNT(*) FROM events) AS total_events,
           COALESCE((SELECT jsonb_object_agg(destination_type, n) FROM (
             SELECT destination_type, COUNT(*) AS n FROM events GROUP BY 1) d), '{}'::jsonb)
             AS by_destination,
           COALESCE((SELECT jsonb_object_agg(action_taken, n) FROM (
             SELECT action_taken, COUNT(*) AS n FROM events GROUP BY 1) a), '{}'::jsonb)
             AS by_action,
           COALESCE((SELECT jsonb_object_agg(level, n) FROM (
             SELECT level, COUNT(*) AS n FROM events GROUP BY 1) l), '{}'::jsonb)
             AS by_classification",
    )
    .bind(from)
    .bind(to)
    .fetch_one(pool)
    .await
}

/// A destination content was sent to.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct DestinationRow {
    pub destination: String,
    pub destination_type: String,
    pub event_count: i64,
    #[serde(skip)]
    pub first_seen: i64,
    pub last_seen: i64,
}

/// The latest one first.
pub async fn egress_destinations(pool: &PgPool) -> Result<Vec<DestinationRow>, sqlx::Error> {
    sqlx::query_as::<_, DestinationRow>(
        "SELECT destination_type AS destination, destination_type, COUNT(*) AS event_count,
                COALESCE(MIN(created_at), 0) AS first_seen, COALESCE(MAX(created_at), 0) AS last_seen
         FROM dlp.egress_log GROUP BY destination_type ORDER BY last_seen DESC, destination_type",
    )
    .fetch_all(pool)
    .await
}

/// How many events each hour since `from` had: the hours that had any, as
/// (the hour's start in Unix ms, events).
pub async fn egress_per_hour(pool: &PgPool, from: i64) -> Result<Vec<(i64, i64)>, sqlx::Error> {
    sqlx::query_as(
        "SELECT created_at / 3600000 * 3600000 AS hour, COUNT(*) FROM dlp.egress_log
         WHERE created_at >= $1 GROUP BY 1 ORDER BY 1",
    )
    .bind(from)
    .fetch_all(pool)
    .await
}

/// When restricted content last got out since `from`.
pub async fn last_restricted_egress(pool: &PgPool, from: i64) -> Result<Option<i64>, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT MAX(created_at) FROM dlp.egress_log
         WHERE created_at >= $1 AND classification_level = 'restricted'
           AND action_taken = 'allowed'",
    )
    .bind(from)
    .fetch_one(pool)
    .await
}

// ── Watermarks ───────────────────────────────────────────────────────────────

pub async fn record_watermark(
    pool: &PgPool,
    payload: &crate::privacy::watermark::Payload,
    algorithm: &str,
) -> Result<(), sqlx::Error> {
    let data = serde_json::json!({
        "tenantId": payload.tenant_id,
        "userId": payload.user_id,
        "contentId": payload.content_id,
        "timestamp": payload.timestamp,
    });
    sqlx::query(
        "INSERT INTO dlp.watermarks
           (id, content_id, content_type, watermark_data, algorithm, created_at)
         VALUES ($1, $2, 'text', $3, $4, $5)",
    )
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(&payload.content_id)
    .bind(data.to_string())
    .bind(algorithm)
    .bind(payload.timestamp)
    .execute(pool)
    .await?;
    Ok(())
}

// ── Retention ────────────────────────────────────────────────────────────────

/// How long classifications of a content type are kept.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct RetentionRow {
    pub id: String,
    pub content_type: String,
    pub retention_days: i32,
    /// Every level when unset.
    pub classification_level: Option<String>,
    pub enabled: Option<bool>,
    pub last_purge_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
    pub tenant_id: String,
}

pub async fn list_retention(pool: &PgPool) -> Result<Vec<RetentionRow>, sqlx::Error> {
    sqlx::query_as::<_, RetentionRow>(
        "SELECT * FROM dlp.retention_policies ORDER BY created_at DESC, id DESC",
    )
    .fetch_all(pool)
    .await
}

/// Returns the new policy's id.
pub async fn create_retention(
    pool: &PgPool,
    content_type: &str,
    days: i32,
    level: Option<&str>,
    enabled: bool,
) -> Result<String, sqlx::Error> {
    sqlx::query_scalar(
        "INSERT INTO dlp.retention_policies
           (id, content_type, retention_days, classification_level, enabled, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $6) RETURNING id",
    )
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(content_type)
    .bind(days)
    .bind(level)
    .bind(enabled)
    .bind(now_ms())
    .fetch_one(pool)
    .await
}

/// What is `None` stays as it is.
pub async fn update_retention(
    pool: &PgPool,
    id: &str,
    days: Option<i32>,
    level: Option<&str>,
    enabled: Option<bool>,
) -> Result<bool, sqlx::Error> {
    let result = sqlx::query(
        "UPDATE dlp.retention_policies SET
           retention_days = COALESCE($2, retention_days),
           classification_level = COALESCE($3, classification_level),
           enabled = COALESCE($4, enabled), updated_at = $5
         WHERE id = $1",
    )
    .bind(id)
    .bind(days)
    .bind(level)
    .bind(enabled)
    .bind(now_ms())
    .execute(pool)
    .await?;
    Ok(result.rows_affected() > 0)
}

pub async fn delete_retention(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM dlp.retention_policies WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}

/// Which classifications (c) a policy (p) lets go of at the time `$1`.
macro_rules! expired {
    () => {
        "p.enabled AND c.content_type = p.content_type
         AND c.classified_at < $1 - p.retention_days::bigint * 86400000
         AND (p.classification_level IS NULL OR c.classification_level = p.classification_level)"
    };
}

/// How many classifications a policy would remove.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct Eligible {
    pub policy_id: String,
    pub content_type: String,
    pub classification_level: Option<String>,
    pub eligible_count: i64,
}

/// What a purge would remove now, by the policies that would remove anything.
pub async fn preview_purge(pool: &PgPool) -> Result<Vec<Eligible>, sqlx::Error> {
    sqlx::query_as::<_, Eligible>(concat!(
        "SELECT p.id AS policy_id, p.content_type, p.classification_level,
                COUNT(*) AS eligible_count
         FROM dlp.retention_policies p JOIN dlp.classifications c ON ",
        expired!(),
        " GROUP BY p.id ORDER BY p.created_at DESC"
    ))
    .bind(now_ms())
    .fetch_all(pool)
    .await
}

/// Remove the classifications kept past their time; returns how many.
pub async fn purge(pool: &PgPool) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar(concat!(
        "WITH purged AS (
           DELETE FROM dlp.classifications c USING dlp.retention_policies p WHERE ",
        expired!(),
        " RETURNING p.id),
         noted AS (
           UPDATE dlp.retention_policies SET last_purge_at = $1
           WHERE id IN (SELECT id FROM purged))
         SELECT COUNT(*) FROM purged"
    ))
    .bind(now_ms())
    .fetch_one(pool)
    .await
}
