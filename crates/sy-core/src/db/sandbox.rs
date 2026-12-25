//! Artifact scan history (`sandbox.scan_history`), as the TS
//! `ScanHistoryStore` wrote it.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::PgPool;

/// One scan, serialized as the TS `ScanHistoryRow`.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ScanRow {
    pub id: String,
    pub artifact_id: String,
    pub artifact_type: String,
    pub source_context: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub personality_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    pub verdict: String,
    pub finding_count: i32,
    pub worst_severity: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub intent_score: Option<f32>,
    pub scan_duration_ms: i32,
    pub findings: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub threat_assessment: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tenant_id: Option<String>,
    pub created_at: i64,
}

macro_rules! scan_columns {
    () => {
        "id::text, artifact_id::text, artifact_type, source_context, personality_id::text, user_id,
         verdict, finding_count, worst_severity, intent_score, scan_duration_ms,
         COALESCE(findings, '[]'::jsonb) AS findings, threat_assessment, tenant_id, created_at"
    };
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanFilter {
    pub verdict: Option<String>,
    pub source_context: Option<String>,
    pub personality_id: Option<String>,
    /// Unix milliseconds.
    pub from: Option<i64>,
    pub to: Option<i64>,
}

macro_rules! scan_filter {
    () => {
        " FROM sandbox.scan_history
         WHERE ($1::text IS NULL OR verdict = $1) AND ($2::text IS NULL OR source_context = $2)
           AND ($3::text IS NULL OR personality_id::text = $3)
           AND ($4::bigint IS NULL OR created_at >= $4) AND ($5::bigint IS NULL OR created_at <= $5)"
    };
}

/// Scans, newest first, and the total.
pub async fn list_scans(
    pool: &PgPool,
    filter: &ScanFilter,
    limit: i64,
    offset: i64,
) -> Result<(Vec<ScanRow>, i64), sqlx::Error> {
    let total: i64 = sqlx::query_scalar(concat!("SELECT COUNT(*)", scan_filter!()))
        .bind(&filter.verdict)
        .bind(&filter.source_context)
        .bind(&filter.personality_id)
        .bind(filter.from)
        .bind(filter.to)
        .fetch_one(pool)
        .await?;
    let rows = sqlx::query_as::<_, ScanRow>(concat!(
        "SELECT ",
        scan_columns!(),
        scan_filter!(),
        " ORDER BY created_at DESC LIMIT $6 OFFSET $7"
    ))
    .bind(&filter.verdict)
    .bind(&filter.source_context)
    .bind(&filter.personality_id)
    .bind(filter.from)
    .bind(filter.to)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

pub async fn get_scan(pool: &PgPool, id: &str) -> Result<Option<ScanRow>, sqlx::Error> {
    sqlx::query_as::<_, ScanRow>(concat!(
        "SELECT ",
        scan_columns!(),
        " FROM sandbox.scan_history WHERE id::text = $1"
    ))
    .bind(id)
    .fetch_optional(pool)
    .await
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanStats {
    pub total: i64,
    pub by_verdict: BTreeMap<String, i64>,
    pub by_severity: BTreeMap<String, i64>,
    pub avg_duration_ms: f64,
    pub last24h: i64,
}

pub async fn scan_stats(pool: &PgPool) -> Result<ScanStats, sqlx::Error> {
    let day_ago = chrono::Utc::now().timestamp_millis() - 86_400_000;
    let (total, avg_duration_ms, last24h): (i64, f64, i64) = sqlx::query_as(
        "SELECT COUNT(*), COALESCE(AVG(scan_duration_ms), 0)::float8,
                COUNT(*) FILTER (WHERE created_at >= $1)
         FROM sandbox.scan_history",
    )
    .bind(day_ago)
    .fetch_one(pool)
    .await?;
    let by_verdict: Vec<(String, i64)> =
        sqlx::query_as("SELECT verdict, COUNT(*) FROM sandbox.scan_history GROUP BY verdict")
            .fetch_all(pool)
            .await?;
    let by_severity: Vec<(String, i64)> = sqlx::query_as(
        "SELECT worst_severity, COUNT(*) FROM sandbox.scan_history GROUP BY worst_severity",
    )
    .fetch_all(pool)
    .await?;
    Ok(ScanStats {
        total,
        by_verdict: by_verdict.into_iter().collect(),
        by_severity: by_severity.into_iter().collect(),
        avg_duration_ms,
        last24h,
    })
}
