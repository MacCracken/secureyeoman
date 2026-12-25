//! Execution storage — sandboxed execution sessions, their history, and the
//! approvals runs wait for (TS `ExecutionStorage`).
use serde::Serialize;
use sqlx::PgPool;

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionSessionRow {
    pub id: String,
    pub runtime: String,
    pub status: String,
    /// Unix ms, like every time here.
    pub created_at: i64,
    pub last_activity: i64,
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionRow {
    pub id: String,
    pub session_id: String,
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub duration: i32,
    pub truncated: bool,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalRow {
    pub id: String,
    pub request_id: String,
    pub status: String,
    pub requested_at: i64,
    pub resolved_at: Option<i64>,
}

/// Executions (of one session, when given), newest first, and the total.
pub async fn list_executions(
    pool: &PgPool,
    session_id: Option<&str>,
    limit: i64,
    offset: i64,
) -> Result<(Vec<ExecutionRow>, i64), sqlx::Error> {
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM execution.history WHERE $1::text IS NULL OR session_id = $1",
    )
    .bind(session_id)
    .fetch_one(pool)
    .await?;
    let rows = sqlx::query_as::<_, ExecutionRow>(
        "SELECT id, session_id, exit_code, stdout, stderr, duration, truncated,
                (EXTRACT(EPOCH FROM created_at) * 1000)::bigint AS created_at
         FROM execution.history WHERE $1::text IS NULL OR session_id = $1
         ORDER BY execution.history.created_at DESC, id DESC LIMIT $2 OFFSET $3",
    )
    .bind(session_id)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

/// Sessions, newest first, and how many there are.
pub async fn list_sessions(
    pool: &PgPool,
    limit: i64,
    offset: i64,
) -> Result<(Vec<ExecutionSessionRow>, i64), sqlx::Error> {
    let total: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM execution.sessions")
        .fetch_one(pool)
        .await?;
    let rows = sqlx::query_as::<_, ExecutionSessionRow>(
        "SELECT id, runtime, status,
                (EXTRACT(EPOCH FROM created_at) * 1000)::bigint AS created_at,
                (EXTRACT(EPOCH FROM last_activity) * 1000)::bigint AS last_activity
         FROM execution.sessions
         ORDER BY execution.sessions.created_at DESC, id DESC LIMIT $1 OFFSET $2",
    )
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

/// Get a single session by ID.
pub async fn get_session(
    pool: &PgPool,
    id: &str,
) -> Result<Option<ExecutionSessionRow>, sqlx::Error> {
    sqlx::query_as::<_, ExecutionSessionRow>(
        "SELECT id, runtime, status,
                (EXTRACT(EPOCH FROM created_at) * 1000)::bigint AS created_at,
                (EXTRACT(EPOCH FROM last_activity) * 1000)::bigint AS last_activity
         FROM execution.sessions WHERE id = $1",
    )
    .bind(id)
    .fetch_optional(pool)
    .await
}

/// Decide a pending approval; `None` when there is none with this id.
pub async fn resolve_approval(
    pool: &PgPool,
    id: &str,
    approved: bool,
) -> Result<Option<ApprovalRow>, sqlx::Error> {
    sqlx::query_as::<_, ApprovalRow>(
        "UPDATE execution.approvals
         SET status = CASE WHEN $2 THEN 'approved' ELSE 'rejected' END, resolved_at = now()
         WHERE id = $1 AND status = 'pending'
         RETURNING id, request_id, status,
                   (EXTRACT(EPOCH FROM requested_at) * 1000)::bigint AS requested_at,
                   (EXTRACT(EPOCH FROM resolved_at) * 1000)::bigint AS resolved_at",
    )
    .bind(id)
    .bind(approved)
    .fetch_optional(pool)
    .await
}

/// Terminate an active session (TS `terminateSession`). The row and its
/// execution history stay: deleting the session cascaded the history away.
pub async fn terminate_session(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query(
        "UPDATE execution.sessions SET status = 'terminated', last_activity = now()
         WHERE id = $1 AND status = 'active'",
    )
    .bind(id)
    .execute(pool)
    .await?;
    Ok(result.rows_affected() > 0)
}
