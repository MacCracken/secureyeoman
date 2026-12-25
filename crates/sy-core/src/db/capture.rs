//! Capture consent storage — `capture.consents`: who asked to capture whose
//! screen, and what they answered. The TS gateway kept these in memory.

use serde::{Deserialize, Serialize};
use sqlx::PgPool;

/// A consent as the TS `CaptureConsent`; times are Unix ms.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct CaptureConsentRow {
    pub id: uuid::Uuid,
    pub user_id: String,
    pub requested_by: String,
    pub requested_at: i64,
    pub expires_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub granted_at: Option<i64>,
    pub scope: serde_json::Value,
    /// A request nobody answered in time reads as `expired`.
    pub status: String,
}

/// What to capture, and why.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Scope {
    pub resource: String,
    /// Seconds.
    pub duration: u32,
    pub purpose: String,
}

/// Every read or update of a consent selects these columns.
macro_rules! consent {
    ($before:literal, $after:literal) => {
        concat!(
            $before,
            " id, user_id, requested_by, scope,
              (EXTRACT(EPOCH FROM COALESCE(created_at, now())) * 1000)::bigint AS requested_at,
              (EXTRACT(EPOCH FROM expires_at) * 1000)::bigint AS expires_at,
              (EXTRACT(EPOCH FROM granted_at) * 1000)::bigint AS granted_at,
              CASE WHEN status = 'pending' AND expires_at <= now() THEN 'expired'
                   ELSE status END AS status ",
            $after
        )
    };
}

/// Ask `user_id` for their consent; the request expires after `timeout_ms`.
pub async fn request(
    pool: &PgPool,
    user_id: &str,
    requested_by: &str,
    scope: &Scope,
    timeout_ms: u32,
) -> Result<CaptureConsentRow, sqlx::Error> {
    sqlx::query_as::<_, CaptureConsentRow>(consent!(
        "INSERT INTO capture.consents (requested_by, user_id, scope, purpose, status, expires_at)
         VALUES ($1, $2, $3, $4, 'pending', now() + $5 * interval '1 millisecond')
         RETURNING",
        ""
    ))
    .bind(requested_by)
    .bind(user_id)
    .bind(sqlx::types::Json(scope))
    .bind(&scope.purpose)
    .bind(f64::from(timeout_ms))
    .fetch_one(pool)
    .await
}

pub async fn get(pool: &PgPool, id: uuid::Uuid) -> Result<Option<CaptureConsentRow>, sqlx::Error> {
    sqlx::query_as::<_, CaptureConsentRow>(consent!(
        "SELECT",
        "FROM capture.consents WHERE id = $1"
    ))
    .bind(id)
    .fetch_optional(pool)
    .await
}

/// What `user_id` has yet to answer, oldest first.
pub async fn list_pending(
    pool: &PgPool,
    user_id: &str,
) -> Result<Vec<CaptureConsentRow>, sqlx::Error> {
    sqlx::query_as::<_, CaptureConsentRow>(consent!(
        "SELECT",
        "FROM capture.consents
         WHERE user_id = $1 AND status = 'pending' AND (expires_at IS NULL OR expires_at > now())
         ORDER BY created_at"
    ))
    .bind(user_id)
    .fetch_all(pool)
    .await
}

/// Grant a request that is still open.
pub async fn grant(
    pool: &PgPool,
    id: uuid::Uuid,
) -> Result<Option<CaptureConsentRow>, sqlx::Error> {
    sqlx::query_as::<_, CaptureConsentRow>(consent!(
        "UPDATE capture.consents SET status = 'granted', granted_at = now()
         WHERE id = $1 AND status = 'pending' AND (expires_at IS NULL OR expires_at > now())
         RETURNING",
        ""
    ))
    .bind(id)
    .fetch_optional(pool)
    .await
}

/// Move a consent from one status to another; `None` when it is not in `from`.
pub async fn change_status(
    pool: &PgPool,
    id: uuid::Uuid,
    from: &str,
    to: &str,
) -> Result<Option<CaptureConsentRow>, sqlx::Error> {
    sqlx::query_as::<_, CaptureConsentRow>(consent!(
        "UPDATE capture.consents SET status = $3 WHERE id = $1 AND status = $2 RETURNING",
        ""
    ))
    .bind(id)
    .bind(from)
    .bind(to)
    .fetch_optional(pool)
    .await
}
