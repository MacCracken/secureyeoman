//! ML security summary — detections recorded in the audit log, scored and
//! bucketed as the TS gateway did. It involves no model.

use axum::extract::{Query, State};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::db::audit;
use crate::routes::respond::{db_unavailable, internal_error};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new().route("/api/v1/security/ml/summary", get(summary))
}

/// An audit event counted as a detection: its points towards the risk score,
/// and the most it can add.
const DETECTIONS: &[(&str, i64, i64)] = &[
    ("anomaly", 10, 30),
    ("injection_attempt", 15, 40),
    ("sandbox_violation", 20, 30),
    ("secret_access", 5, 20),
];

const HOUR_MS: i64 = 60 * 60 * 1000;
const DAY_MS: i64 = 24 * HOUR_MS;

#[derive(Deserialize)]
struct SummaryQuery {
    period: Option<String>,
}

/// The 0-100 risk score of `(event, bucket, count)` rows, and its level.
fn risk(total_of: impl Fn(&str) -> i64) -> (i64, &'static str) {
    let score = DETECTIONS
        .iter()
        .map(|&(event, points, cap)| (total_of(event) * points).min(cap))
        .sum::<i64>()
        .min(100);
    let level = match score {
        75.. => "critical",
        50.. => "high",
        25.. => "medium",
        _ => "low",
    };
    (score, level)
}

/// GET /api/v1/security/ml/summary — `?period=` 24h, 7d (default) or 30d.
/// `enabled` is false: this server has no anomaly detector, and the policy
/// refuses to switch one on.
async fn summary(State(state): State<AppState>, Query(q): Query<SummaryQuery>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let (period, bucket_ms, buckets) = match q.period.as_deref() {
        Some("24h") => ("24h", HOUR_MS, 24),
        Some("30d") => ("30d", DAY_MS, 30),
        _ => ("7d", DAY_MS, 7),
    };
    let from = chrono::Utc::now().timestamp_millis() - buckets * bucket_ms;
    let events: Vec<&str> = DETECTIONS.iter().map(|&(event, ..)| event).collect();
    let rows = match audit::count_events(pool, &events, from, bucket_ms).await {
        Ok(rows) => rows,
        Err(e) => return internal_error(e),
    };
    let total_of = |event: &str| -> i64 {
        rows.iter()
            .filter(|(e, ..)| e == event)
            .map(|(.., count)| count)
            .sum()
    };
    let (risk_score, risk_level) = risk(total_of);
    let trend: Vec<Value> = (0..buckets)
        .map(|i| {
            let timestamp = from + i * bucket_ms;
            let label = chrono::DateTime::from_timestamp_millis(timestamp)
                .map(|t| {
                    let format = if period == "24h" {
                        "%Y-%m-%dT%H:00"
                    } else {
                        "%Y-%m-%d"
                    };
                    t.format(format).to_string()
                })
                .unwrap_or_default();
            let count: i64 = rows
                .iter()
                .filter(|(_, bucket, _)| *bucket == i)
                .map(|(.., count)| count)
                .sum();
            json!({ "bucket": label, "timestamp": timestamp, "count": count })
        })
        .collect();
    Json(json!({
        "enabled": false,
        "period": period,
        "riskScore": risk_score,
        "riskLevel": risk_level,
        "detections": {
            "anomaly": total_of("anomaly"),
            "injectionAttempt": total_of("injection_attempt"),
            "sandboxViolation": total_of("sandbox_violation"),
            "secretAccess": total_of("secret_access"),
            "total": rows.iter().map(|(.., count)| count).sum::<i64>(),
        },
        "trend": trend,
    }))
    .into_response()
}

#[cfg(test)]
mod tests {
    use super::risk;

    #[test]
    fn each_kind_of_detection_is_capped() {
        assert_eq!(risk(|_| 0), (0, "low"));
        assert_eq!(
            risk(|e| if e == "secret_access" { 900 } else { 0 }),
            (20, "low")
        );
        assert_eq!(risk(|e| if e == "anomaly" { 3 } else { 0 }), (30, "medium"));
        assert_eq!(risk(|_| 900), (100, "critical"));
    }
}
