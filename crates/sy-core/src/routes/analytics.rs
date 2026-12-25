//! Analytics routes — conversation analytics, model usage and cost, and the
//! figures behind the dashboard's metrics page.
//!
//! A figure this server does not measure is `null`, so a client can tell "no
//! data" from "none". The analysers that fill the `analytics` tables ran in
//! the TS gateway; here their results are read, not extended.

use std::collections::BTreeMap;
use std::time::Duration;

use axum::extract::{Path, Query, State};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{Datelike, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::PgPool;

use crate::db::analytics::{self, AuditCounts, DAY_MS, UsageFilter};
use crate::routes::Page;
use crate::routes::respond::{bad_request, db_unavailable, internal_error};
use crate::state::AppState;

/// How far back the cost breakdown looks: the TS gateway kept usage records
/// for this long.
const USAGE_RETENTION_MS: i64 = 90 * DAY_MS;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/analytics/sentiment/trend/{personalityId}",
            get(sentiment_trend),
        )
        .route("/api/v1/analytics/engagement", get(engagement_of_all))
        .route(
            "/api/v1/analytics/engagement/{personalityId}",
            get(engagement_of_one),
        )
        .route("/api/v1/analytics/phrases/{personalityId}", get(phrases))
        .route("/api/v1/analytics/entities", get(search_entities))
        .route(
            "/api/v1/analytics/entities/top/{personalityId}",
            get(top_entities),
        )
        .route("/api/v1/analytics/anomalies", get(anomalies))
        .route("/api/v1/metrics", get(system_metrics))
        .route("/api/v1/costs/breakdown", get(costs_breakdown))
        .route("/api/v1/costs/history", get(costs_history))
        .route("/api/v1/costs/reset", post(costs_reset))
}

// ── Conversation analytics ───────────────────────────────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Period {
    days: Option<i32>,
    period_days: Option<i32>,
}

impl Period {
    fn days(&self) -> i32 {
        self.days.or(self.period_days).unwrap_or(30).clamp(1, 3650)
    }
}

async fn sentiment_trend(
    State(state): State<AppState>,
    Path(personality_id): Path<String>,
    Query(period): Query<Period>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match analytics::sentiment_trend(pool, &personality_id, period.days()).await {
        Ok(trend) => Json(json!({ "trend": trend })).into_response(),
        Err(e) => internal_error(e),
    }
}

async fn engagement_of_all(
    State(state): State<AppState>,
    Query(period): Query<Period>,
) -> Response {
    engagement(&state, None, period.days()).await
}

async fn engagement_of_one(
    State(state): State<AppState>,
    Path(personality_id): Path<String>,
    Query(period): Query<Period>,
) -> Response {
    engagement(&state, Some(&personality_id), period.days()).await
}

async fn engagement(state: &AppState, personality_id: Option<&str>, days: i32) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let now = Utc::now().timestamp_millis();
    let from = now - i64::from(days) * DAY_MS;
    let queried = async {
        let e = analytics::engagement(pool, personality_id, from, now - DAY_MS).await?;
        let calls = analytics::tool_calls(pool, personality_id, from).await?;
        Ok((e, calls))
    }
    .await;
    match queried {
        Ok((e, (calls, succeeded))) => Json(json!({
            "personalityId": personality_id,
            "periodDays": days,
            "avgConversationLength": round(share(e.messages, e.conversations).unwrap_or(0.0), 100.0),
            "followUpRate": round(share(e.followed_up, e.conversations).unwrap_or(0.0), 10_000.0),
            "abandonmentRate": round(share(e.abandoned, e.conversations).unwrap_or(0.0), 10_000.0),
            "toolCallSuccessRate": share(succeeded, calls).map(|r| round(r, 10_000.0)),
            "totalConversations": e.conversations,
        }))
        .into_response(),
        Err(e) => internal_error(e),
    }
}

/// `part` of `whole`; `None` when there is no whole to take a part of.
fn share(part: i64, whole: i64) -> Option<f64> {
    (whole > 0).then(|| part as f64 / whole as f64)
}

fn round(n: f64, scale: f64) -> f64 {
    (n * scale).round() / scale
}

async fn phrases(
    State(state): State<AppState>,
    Path(personality_id): Path<String>,
    Query(page): Query<Page>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match analytics::key_phrases(pool, &personality_id, page.limit(50)).await {
        Ok(phrases) => Json(json!({ "phrases": phrases })).into_response(),
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EntitySearch {
    entity: Option<String>,
    entity_type: Option<String>,
}

/// GET /analytics/entities?entity=&entityType= — any type when none is given.
async fn search_entities(
    State(state): State<AppState>,
    Query(search): Query<EntitySearch>,
    Query(page): Query<Page>,
) -> Response {
    let Some(entity) = search.entity.filter(|e| !e.is_empty()) else {
        return bad_request("entity query param required");
    };
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let entity_type = search.entity_type.filter(|t| !t.is_empty());
    match analytics::search_entities(
        pool,
        entity_type.as_deref(),
        &entity,
        page.limit(20),
        page.offset(),
    )
    .await
    {
        Ok(results) => Json(json!({ "results": results })).into_response(),
        Err(e) => internal_error(e),
    }
}

async fn top_entities(
    State(state): State<AppState>,
    Path(personality_id): Path<String>,
    Query(page): Query<Page>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match analytics::top_entities(pool, &personality_id, page.limit(20)).await {
        Ok(entities) => Json(json!({ "entities": entities })).into_response(),
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AnomalyFilter {
    anomaly_type: Option<String>,
}

async fn anomalies(
    State(state): State<AppState>,
    Query(filter): Query<AnomalyFilter>,
    Query(page): Query<Page>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match analytics::anomalies(pool, filter.anomaly_type.as_deref(), page.limit(50)).await {
        Ok((anomalies, total)) => {
            Json(json!({ "anomalies": anomalies, "total": total })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

// ── Costs ────────────────────────────────────────────────────

/// GET /costs/breakdown — stored usage per provider. Recommendations came from
/// an analyser that is not ported.
async fn costs_breakdown(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let from = Utc::now().timestamp_millis() - USAGE_RETENTION_MS;
    match analytics::provider_usage(pool, from).await {
        Ok(rows) => {
            let by_provider: BTreeMap<String, _> =
                rows.into_iter().map(|r| (r.provider.clone(), r)).collect();
            Json(json!({ "byProvider": by_provider, "recommendations": [] })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HistoryQuery {
    from: Option<String>,
    to: Option<String>,
    provider: Option<String>,
    model: Option<String>,
    personality_id: Option<String>,
    group_by: Option<String>,
}

/// GET /costs/history — usage per day or hour. `from` and `to` are Unix ms;
/// an empty filter counts as none, as the dashboard's form sends it.
async fn costs_history(
    State(state): State<AppState>,
    Query(query): Query<HistoryQuery>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let given = |v: Option<String>| v.filter(|v| !v.is_empty());
    let (Ok(from), Ok(to)) = (
        given(query.from).map(|v| v.parse()).transpose(),
        given(query.to).map(|v| v.parse()).transpose(),
    ) else {
        return bad_request("from and to must be Unix timestamps in milliseconds");
    };
    let filter = UsageFilter {
        from,
        to,
        provider: given(query.provider),
        model: given(query.model),
        personality_id: given(query.personality_id),
        hourly: query.group_by.as_deref() == Some("hour"),
    };
    match analytics::usage_history(pool, &filter).await {
        Ok(records) => {
            let totals = json!({
                "inputTokens": records.iter().map(|r| r.input_tokens).sum::<i64>(),
                "outputTokens": records.iter().map(|r| r.output_tokens).sum::<i64>(),
                "totalTokens": records.iter().map(|r| r.total_tokens).sum::<i64>(),
                "costUsd": records.iter().map(|r| r.cost_usd).sum::<f64>(),
                "calls": records.iter().map(|r| r.calls).sum::<i64>(),
            });
            Json(json!({ "records": records, "totals": totals })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
struct ResetRequest {
    stat: String,
}

async fn costs_reset(State(state): State<AppState>, Json(body): Json<ResetRequest>) -> Response {
    if !matches!(body.stat.as_str(), "errors" | "latency") {
        return bad_request("stat must be \"errors\" or \"latency\"");
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match analytics::reset_usage_stat(pool, &body.stat).await {
        Ok(()) => Json(json!({ "success": true, "stat": body.stat })).into_response(),
        Err(e) => internal_error(e),
    }
}

// ── System metrics ───────────────────────────────────────────

/// GET /metrics — a section whose data cannot be read is all `null`.
async fn system_metrics(State(state): State<AppState>) -> Response {
    let (tasks, usage, audit) = match state.db() {
        Some(pool) => (
            measured("task", task_metrics(pool).await),
            measured(
                "usage",
                analytics::usage_totals(pool, start_of_today(), start_of_month()).await,
            ),
            measured("audit", analytics::audit_counts(pool).await),
        ),
        None => (None, None, None),
    };
    // The audit chain as last verified (at boot, or on request).
    let verification = match (state.db(), state.audit()) {
        (Some(pool), Some(trail)) => trail.last_or_verify(pool).await.ok(),
        _ => None,
    };
    let mut security = security_metrics(audit.as_ref());
    security["auditChainValid"] = json!(verification.as_ref().map(|v| v.valid));
    security["lastAuditVerification"] = json!(verification.as_ref().map(|v| v.verified_at));

    let mut resources = json!(usage.unwrap_or_default());
    let (memory, cpu, disk) = tokio::join!(memory_mb(), cpu_percent(), disk_mb());
    resources["cpuPercent"] = json!(cpu);
    resources["memoryUsedMb"] = json!(memory.map(|(used, _)| used));
    resources["memoryLimitMb"] = json!(memory.map(|(_, total)| total));
    resources["memoryPercent"] =
        json!(memory.map(|(used, total)| (used as f64 / total as f64 * 100.0).round()));
    resources["diskUsedMb"] = json!(disk.map(|(used, _)| used));
    resources["diskLimitMb"] = json!(disk.map(|(_, total)| total));

    Json(json!({
        "timestamp": Utc::now().timestamp_millis(),
        "tasks": tasks.unwrap_or_default(),
        "resources": resources,
        "security": security,
    }))
    .into_response()
}

fn measured<T>(what: &str, result: Result<T, sqlx::Error>) -> Option<T> {
    result
        .inspect_err(|e| tracing::error!(error = %e, "{what} metrics unavailable"))
        .ok()
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct TaskMetrics {
    total: Option<i64>,
    tasks_today: Option<i64>,
    by_status: Option<BTreeMap<String, i64>>,
    by_type: Option<BTreeMap<String, i64>>,
    success_rate: Option<f64>,
    failure_rate: Option<f64>,
    avg_duration_ms: Option<f64>,
    min_duration_ms: Option<i64>,
    max_duration_ms: Option<i64>,
    p50_duration_ms: Option<f64>,
    p95_duration_ms: Option<f64>,
    p99_duration_ms: Option<f64>,
    queue_depth: Option<i64>,
    in_progress: Option<i64>,
}

async fn task_metrics(pool: &PgPool) -> Result<TaskMetrics, sqlx::Error> {
    let durations = analytics::task_durations(pool, start_of_today()).await?;
    let mut by_status: BTreeMap<String, i64> = BTreeMap::new();
    let mut by_type: BTreeMap<String, i64> = BTreeMap::new();
    for (status, kind, n) in analytics::task_counts(pool).await? {
        *by_status.entry(status).or_default() += n;
        *by_type.entry(kind).or_default() += n;
    }
    let count = |status: &str| by_status.get(status).copied().unwrap_or(0);
    let finished = ["completed", "failed", "timeout", "cancelled"]
        .into_iter()
        .map(count)
        .sum();
    let success_rate = share(count("completed"), finished);
    Ok(TaskMetrics {
        total: Some(durations.total),
        tasks_today: Some(durations.today),
        success_rate,
        failure_rate: success_rate.map(|r| 1.0 - r),
        avg_duration_ms: durations.avg,
        min_duration_ms: durations.min,
        max_duration_ms: durations.max,
        p50_duration_ms: durations.p50,
        p95_duration_ms: durations.p95,
        p99_duration_ms: durations.p99,
        queue_depth: Some(count("pending")),
        in_progress: Some(count("running")),
        by_status: Some(by_status),
        by_type: Some(by_type),
    })
}

/// Midnight UTC, in Unix ms.
pub(crate) fn start_of_today() -> i64 {
    let now = Utc::now().timestamp_millis();
    now - now.rem_euclid(DAY_MS)
}

fn start_of_month() -> i64 {
    start_of_today() - i64::from(Utc::now().day0()) * DAY_MS
}

/// Security figures from the audit chain. Permission checks, sessions and
/// rate limit hits are not counted anywhere; `null` says so.
fn security_metrics(audit: Option<&AuditCounts>) -> Value {
    let count = |event: &str| audit.map(|a| a.by_event.get(event).copied().unwrap_or(0));
    let logins = audit.map(|a| a.logins);
    let failures = count("auth_failure");
    json!({
        "authAttemptsTotal": logins.zip(failures).map(|(ok, failed)| ok + failed),
        "authSuccessTotal": logins,
        "authFailuresTotal": failures,
        "activeSessions": null,
        "permissionChecksTotal": null,
        "permissionDenialsTotal": count("permission_denied"),
        "blockedRequestsTotal": null,
        "rateLimitHitsTotal": null,
        // Nothing in sy-core looks for injections; only the TS gateway's
        // records can say there were any.
        "injectionAttemptsTotal": count("injection_attempt").filter(|n| *n > 0),
        "eventsBySeverity": audit.map(|a| &a.by_level),
        "eventsByType": audit.map(|a| &a.by_event),
        "auditEntriesTotal": audit.map(|a| a.total),
    })
}

/// Used and total memory of the host in MB.
async fn memory_mb() -> Option<(u64, u64)> {
    let info = tokio::fs::read_to_string("/proc/meminfo").await.ok()?;
    let mb = |field: &str| -> Option<u64> {
        let line = info.lines().find_map(|l| l.strip_prefix(field))?;
        Some(line.split_whitespace().next()?.parse::<u64>().ok()? / 1024)
    };
    let total = mb("MemTotal:").filter(|t| *t > 0)?;
    Some((total.saturating_sub(mb("MemAvailable:")?), total))
}

/// The one-minute load average per CPU, capped at 100.
async fn cpu_percent() -> Option<f64> {
    let loadavg = tokio::fs::read_to_string("/proc/loadavg").await.ok()?;
    let load: f64 = loadavg.split_whitespace().next()?.parse().ok()?;
    let cpuinfo = tokio::fs::read_to_string("/proc/cpuinfo").await.ok()?;
    let cpus = cpuinfo
        .lines()
        .filter(|l| l.starts_with("processor"))
        .count()
        .max(1);
    Some((load / cpus as f64 * 100.0).min(100.0).round())
}

/// Used and total space in MB of the disk the server runs on. Asking can hang
/// on a dead network mount, so it neither holds a worker nor waits for ever.
async fn disk_mb() -> Option<(u64, u64)> {
    let read = tokio::task::spawn_blocking(|| {
        let here = std::env::current_dir().ok()?;
        let disks = sysinfo::Disks::new_with_refreshed_list().ok()?;
        let disk = disks
            .iter()
            .filter(|d| here.starts_with(d.mount_point()))
            .max_by_key(|d| d.mount_point().components().count())?;
        let mb = |bytes: u64| bytes / (1024 * 1024);
        let total = disk.total_space();
        (total > 0).then(|| (mb(total.saturating_sub(disk.available_space())), mb(total)))
    });
    tokio::time::timeout(Duration::from_secs(2), read)
        .await
        .ok()?
        .ok()?
}
