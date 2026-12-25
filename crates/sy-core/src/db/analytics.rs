//! Analytics storage — what the TS gateway's analysers stored about
//! conversations (`analytics` schema), engagement computed from the chats
//! themselves, and the usage, task and audit figures behind `/metrics`.
//!
//! Aggregates over no rows come back as `None`: nothing measured is not zero.

use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use serde::Serialize;
use serde_json::Value;
use sqlx::PgPool;

pub const DAY_MS: i64 = 86_400_000;

// ── Sentiment ────────────────────────────────────────────────

#[derive(Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct SentimentDay {
    pub date: String,
    pub positive: i64,
    pub neutral: i64,
    pub negative: i64,
    pub avg_score: f64,
}

/// Analysed turns of one personality per UTC day, oldest day first.
pub async fn sentiment_trend(
    pool: &PgPool,
    personality_id: &str,
    days: i32,
) -> Result<Vec<SentimentDay>, sqlx::Error> {
    sqlx::query_as::<_, SentimentDay>(
        "SELECT to_char(analyzed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS date,
                COUNT(*) FILTER (WHERE sentiment = 'positive') AS positive,
                COUNT(*) FILTER (WHERE sentiment = 'neutral') AS neutral,
                COUNT(*) FILTER (WHERE sentiment = 'negative') AS negative,
                AVG(score)::float8 AS avg_score
         FROM analytics.turn_sentiments
         WHERE personality_id = $1 AND analyzed_at >= now() - make_interval(days => $2)
         GROUP BY 1 ORDER BY 1",
    )
    .bind(personality_id)
    .bind(days)
    .fetch_all(pool)
    .await
}

// ── Engagement ───────────────────────────────────────────────

#[derive(Debug, sqlx::FromRow)]
pub struct Engagement {
    pub conversations: i64,
    pub messages: i64,
    pub followed_up: i64,
    pub abandoned: i64,
}

/// Conversations begun since `from` (Unix ms), of one personality or all.
/// `stale_before` tells an abandoned one from one still going on.
pub async fn engagement(
    pool: &PgPool,
    personality_id: Option<&str>,
    from: i64,
    stale_before: i64,
) -> Result<Engagement, sqlx::Error> {
    sqlx::query_as::<_, Engagement>(
        "SELECT COUNT(*) AS conversations,
                COALESCE(SUM(messages), 0)::bigint AS messages,
                COUNT(*) FILTER (WHERE messages > 2) AS followed_up,
                COUNT(*) FILTER (WHERE messages <= 2 AND updated_at < $3) AS abandoned
         FROM (SELECT c.updated_at, COUNT(*) AS messages
               FROM chat.conversations c
               JOIN chat.messages m ON m.conversation_id = c.id
               WHERE c.created_at >= $2 AND ($1::text IS NULL OR c.personality_id = $1)
               GROUP BY c.id) s",
    )
    .bind(personality_id)
    .bind(from)
    .bind(stale_before)
    .fetch_one(pool)
    .await
}

/// Tool calls in those conversations, and how many of them succeeded.
pub async fn tool_calls(
    pool: &PgPool,
    personality_id: Option<&str>,
    from: i64,
) -> Result<(i64, i64), sqlx::Error> {
    sqlx::query_as(
        "SELECT COUNT(*), COUNT(*) FILTER (WHERE tc->>'success' = 'true')
         FROM chat.messages m
         JOIN chat.conversations c ON c.id = m.conversation_id
         CROSS JOIN LATERAL jsonb_array_elements(
             CASE WHEN jsonb_typeof(m.tool_calls_json) = 'array'
                  THEN m.tool_calls_json ELSE '[]'::jsonb END) AS tc
         WHERE c.created_at >= $2 AND ($1::text IS NULL OR c.personality_id = $1)",
    )
    .bind(personality_id)
    .bind(from)
    .fetch_one(pool)
    .await
}

// ── Entities and key phrases ─────────────────────────────────

#[derive(Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct EntityMatch {
    pub conversation_id: String,
    pub title: String,
    pub mention_count: i64,
}

/// Conversations that mention something like `text`, most mentions first; of
/// one entity type, or of any.
pub async fn search_entities(
    pool: &PgPool,
    entity_type: Option<&str>,
    text: &str,
    limit: i64,
    offset: i64,
) -> Result<Vec<EntityMatch>, sqlx::Error> {
    sqlx::query_as::<_, EntityMatch>(
        "SELECT c.id AS conversation_id, c.title, SUM(e.mention_count)::bigint AS mention_count
         FROM analytics.conversation_entities e
         JOIN chat.conversations c ON c.id = e.conversation_id
         WHERE ($1::text IS NULL OR e.entity_type = $1)
           AND strpos(lower(e.entity_value), lower($2)) > 0
         GROUP BY c.id ORDER BY 3 DESC, c.id
         LIMIT $3 OFFSET $4",
    )
    .bind(entity_type)
    .bind(text)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await
}

#[derive(Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct TopEntity {
    pub entity_type: String,
    pub entity_value: String,
    pub total_mentions: i64,
    pub conversation_count: i64,
}

pub async fn top_entities(
    pool: &PgPool,
    personality_id: &str,
    limit: i64,
) -> Result<Vec<TopEntity>, sqlx::Error> {
    sqlx::query_as::<_, TopEntity>(
        "SELECT entity_type, entity_value, SUM(mention_count)::bigint AS total_mentions,
                COUNT(DISTINCT conversation_id) AS conversation_count
         FROM analytics.conversation_entities
         WHERE personality_id = $1
         GROUP BY entity_type, entity_value
         ORDER BY 3 DESC, entity_value
         LIMIT $2",
    )
    .bind(personality_id)
    .bind(limit)
    .fetch_all(pool)
    .await
}

#[derive(Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct KeyPhrase {
    pub id: String,
    pub personality_id: String,
    pub phrase: String,
    pub frequency: i32,
    pub window_start: DateTime<Utc>,
    pub window_end: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

pub async fn key_phrases(
    pool: &PgPool,
    personality_id: &str,
    limit: i64,
) -> Result<Vec<KeyPhrase>, sqlx::Error> {
    sqlx::query_as::<_, KeyPhrase>(
        "SELECT id, personality_id, phrase, frequency, window_start, window_end, updated_at
         FROM analytics.key_phrases
         WHERE personality_id = $1
         ORDER BY frequency DESC, phrase
         LIMIT $2",
    )
    .bind(personality_id)
    .bind(limit)
    .fetch_all(pool)
    .await
}

// ── Anomalies ────────────────────────────────────────────────

#[derive(Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct Anomaly {
    pub id: String,
    pub anomaly_type: String,
    pub personality_id: Option<String>,
    pub user_id: Option<String>,
    pub severity: String,
    pub details: Value,
    pub detected_at: DateTime<Utc>,
}

/// Newest-first usage anomalies, optionally of one type, and the total.
pub async fn anomalies(
    pool: &PgPool,
    anomaly_type: Option<&str>,
    limit: i64,
) -> Result<(Vec<Anomaly>, i64), sqlx::Error> {
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM analytics.usage_anomalies
         WHERE ($1::text IS NULL OR anomaly_type = $1)",
    )
    .bind(anomaly_type)
    .fetch_one(pool)
    .await?;
    let rows = sqlx::query_as::<_, Anomaly>(
        "SELECT id, anomaly_type, personality_id, user_id, severity, details, detected_at
         FROM analytics.usage_anomalies
         WHERE ($1::text IS NULL OR anomaly_type = $1)
         ORDER BY detected_at DESC, id DESC
         LIMIT $2",
    )
    .bind(anomaly_type)
    .bind(limit)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

// ── Model usage and cost ─────────────────────────────────────

/// Model usage today and this month, from the stored usage records.
#[derive(Debug, Default, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct UsageTotals {
    pub input_tokens_today: Option<i64>,
    pub output_tokens_today: Option<i64>,
    pub tokens_used_today: Option<i64>,
    pub tokens_cached_today: Option<i64>,
    pub cost_usd_today: Option<f64>,
    pub cost_usd_month: Option<f64>,
    pub api_calls_total: Option<i64>,
    pub api_errors_total: Option<i64>,
    pub api_latency_avg_ms: Option<f64>,
}

/// Errors and latency count from their last reset; errors are only known when
/// calls are recorded at all.
pub async fn usage_totals(
    pool: &PgPool,
    today: i64,
    month: i64,
) -> Result<UsageTotals, sqlx::Error> {
    sqlx::query_as::<_, UsageTotals>(
        "WITH resets AS (
             SELECT COALESCE(MAX(reset_at) FILTER (WHERE stat = 'errors'), 0) AS errors,
                    COALESCE(MAX(reset_at) FILTER (WHERE stat = 'latency'), 0) AS latency
             FROM public.usage_resets),
         calls AS (
             SELECT SUM(input_tokens) FILTER (WHERE recorded_at >= $1) AS input_tokens_today,
                    SUM(output_tokens) FILTER (WHERE recorded_at >= $1) AS output_tokens_today,
                    SUM(total_tokens) FILTER (WHERE recorded_at >= $1) AS tokens_used_today,
                    SUM(cached_tokens) FILTER (WHERE recorded_at >= $1) AS tokens_cached_today,
                    SUM(cost_usd) FILTER (WHERE recorded_at >= $1) AS cost_usd_today,
                    SUM(cost_usd) FILTER (WHERE recorded_at >= $2) AS cost_usd_month,
                    COUNT(*) AS calls,
                    AVG(latency_ms) FILTER (WHERE latency_ms > 0
                        AND recorded_at > (SELECT latency FROM resets))::float8
                        AS api_latency_avg_ms
             FROM public.usage_records),
         errors AS (
             SELECT COUNT(*) AS errors,
                    COUNT(*) FILTER (WHERE recorded_at > (SELECT errors FROM resets)) AS recent
             FROM public.usage_error_records)
         SELECT input_tokens_today, output_tokens_today, tokens_used_today, tokens_cached_today,
                cost_usd_today, cost_usd_month, NULLIF(calls, 0) AS api_calls_total,
                CASE WHEN calls + errors > 0 THEN recent END AS api_errors_total,
                api_latency_avg_ms
         FROM calls, errors",
    )
    .bind(today)
    .bind(month)
    .fetch_one(pool)
    .await
}

/// Tokens used, and what they cost in USD, since `from`. Reads those calls
/// only, through the index on their time.
pub async fn usage_since(pool: &PgPool, from: i64) -> Result<(i64, f64), sqlx::Error> {
    sqlx::query_as(
        "SELECT COALESCE(SUM(total_tokens), 0)::bigint, COALESCE(SUM(cost_usd), 0)::float8
         FROM public.usage_records WHERE recorded_at >= $1",
    )
    .bind(from)
    .fetch_one(pool)
    .await
}

#[derive(Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ProviderUsage {
    #[serde(skip)]
    pub provider: String,
    pub input_tokens_used: i64,
    pub output_tokens_used: i64,
    pub tokens_used: i64,
    pub cost_usd: f64,
    pub calls: i64,
    pub errors: i64,
}

/// Usage per provider since `from`, errors since theirs.
pub async fn provider_usage(pool: &PgPool, from: i64) -> Result<Vec<ProviderUsage>, sqlx::Error> {
    sqlx::query_as::<_, ProviderUsage>(
        "SELECT COALESCE(u.provider, e.provider) AS provider,
                COALESCE(u.input_tokens, 0) AS input_tokens_used,
                COALESCE(u.output_tokens, 0) AS output_tokens_used,
                COALESCE(u.total_tokens, 0) AS tokens_used,
                COALESCE(u.cost_usd, 0) AS cost_usd,
                COALESCE(u.calls, 0) AS calls,
                COALESCE(e.errors, 0) AS errors
         FROM (SELECT provider, SUM(input_tokens) AS input_tokens,
                      SUM(output_tokens) AS output_tokens, SUM(total_tokens) AS total_tokens,
                      SUM(cost_usd) AS cost_usd, COUNT(*) AS calls
               FROM public.usage_records WHERE recorded_at >= $1 GROUP BY provider) u
         FULL JOIN (SELECT provider, COUNT(*) AS errors
                    FROM public.usage_error_records WHERE recorded_at >= $1 GROUP BY provider) e
                ON e.provider = u.provider
         ORDER BY 1",
    )
    .bind(from)
    .fetch_all(pool)
    .await
}

#[derive(Debug, Default)]
pub struct UsageFilter {
    pub from: Option<i64>,
    pub to: Option<i64>,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub personality_id: Option<String>,
    pub hourly: bool,
}

#[derive(Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct UsageBucket {
    pub date: String,
    pub provider: String,
    pub model: String,
    pub personality_id: Option<String>,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cached_tokens: i64,
    pub total_tokens: i64,
    pub cost_usd: f64,
    pub calls: i64,
}

/// Usage per UTC day (or hour), provider, model and personality.
pub async fn usage_history(
    pool: &PgPool,
    filter: &UsageFilter,
) -> Result<Vec<UsageBucket>, sqlx::Error> {
    let format = if filter.hourly {
        "YYYY-MM-DD\"T\"HH24:00:00"
    } else {
        "YYYY-MM-DD"
    };
    sqlx::query_as::<_, UsageBucket>(
        "SELECT to_char(to_timestamp(recorded_at / 1000) AT TIME ZONE 'UTC', $6) AS date,
                provider, model, personality_id,
                SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
                SUM(cached_tokens) AS cached_tokens, SUM(total_tokens) AS total_tokens,
                SUM(cost_usd) AS cost_usd, COUNT(*) AS calls
         FROM public.usage_records
         WHERE ($1::bigint IS NULL OR recorded_at >= $1)
           AND ($2::bigint IS NULL OR recorded_at <= $2)
           AND ($3::text IS NULL OR provider = $3)
           AND ($4::text IS NULL OR strpos(lower(model), lower($4)) > 0)
           AND ($5::text IS NULL OR personality_id = $5)
         GROUP BY 1, provider, model, personality_id
         ORDER BY 1, provider, model, personality_id",
    )
    .bind(filter.from)
    .bind(filter.to)
    .bind(&filter.provider)
    .bind(&filter.model)
    .bind(&filter.personality_id)
    .bind(format)
    .fetch_all(pool)
    .await
}

/// Count `stat` ("errors" or "latency") from now on.
pub async fn reset_usage_stat(pool: &PgPool, stat: &str) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO public.usage_resets (stat, reset_at) VALUES ($1, $2)
         ON CONFLICT (stat) DO UPDATE SET reset_at = EXCLUDED.reset_at",
    )
    .bind(stat)
    .bind(Utc::now().timestamp_millis())
    .execute(pool)
    .await?;
    Ok(())
}

// ── Tasks ────────────────────────────────────────────────────

#[derive(Debug, sqlx::FromRow)]
pub struct TaskDurations {
    pub total: i64,
    pub today: i64,
    pub avg: Option<f64>,
    pub min: Option<i64>,
    pub max: Option<i64>,
    pub p50: Option<f64>,
    pub p95: Option<f64>,
    pub p99: Option<f64>,
}

pub async fn task_durations(pool: &PgPool, today: i64) -> Result<TaskDurations, sqlx::Error> {
    sqlx::query_as::<_, TaskDurations>(
        "SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE created_at >= $1) AS today,
                AVG(duration_ms)::float8 AS avg, MIN(duration_ms) AS min, MAX(duration_ms) AS max,
                percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms) AS p50,
                percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms) AS p95,
                percentile_cont(0.99) WITHIN GROUP (ORDER BY duration_ms) AS p99
         FROM task.tasks",
    )
    .bind(today)
    .fetch_one(pool)
    .await
}

/// How many tasks there are of each `(status, type)`.
pub async fn task_counts(pool: &PgPool) -> Result<Vec<(String, String, i64)>, sqlx::Error> {
    sqlx::query_as("SELECT status, type, COUNT(*) FROM task.tasks GROUP BY status, type")
        .fetch_all(pool)
        .await
}

// ── Security events ──────────────────────────────────────────

/// What the audit chain says happened.
#[derive(Debug, Default)]
pub struct AuditCounts {
    pub total: i64,
    pub logins: i64,
    pub by_event: BTreeMap<String, i64>,
    pub by_level: BTreeMap<String, i64>,
}

/// `auth_success` also covers logouts and API key changes, so logins are told
/// apart by their message.
pub async fn audit_counts(pool: &PgPool) -> Result<AuditCounts, sqlx::Error> {
    let rows: Vec<(String, String, i64, i64)> = sqlx::query_as(
        "SELECT event, level, COUNT(*),
                COUNT(*) FILTER (WHERE event = 'auth_success'
                    AND message IN ('Admin login', 'User logged in via OIDC'))
         FROM audit.entries GROUP BY event, level",
    )
    .fetch_all(pool)
    .await?;
    let mut counts = AuditCounts::default();
    for (event, level, n, logins) in rows {
        counts.total += n;
        counts.logins += logins;
        *counts.by_event.entry(event).or_default() += n;
        *counts.by_level.entry(level).or_default() += n;
    }
    Ok(counts)
}
