//! Task storage — execution tasks via PostgreSQL (`task.tasks`).

use serde::Serialize;
use sqlx::PgPool;

/// A task, serialized as the TS `Task`: what it lacks is left out.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct TaskRow {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub correlation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_task_id: Option<String>,
    pub r#type: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub input_hash: String,
    pub status: String,
    #[serde(rename = "result", skip_serializing_if = "Option::is_none")]
    pub result_json: Option<serde_json::Value>,
    #[serde(rename = "resources", skip_serializing_if = "Option::is_none")]
    pub resources_json: Option<serde_json::Value>,
    #[serde(rename = "securityContext")]
    pub security_context_json: serde_json::Value,
    pub timeout_ms: i32,
    pub created_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<i64>,
}

/// Which tasks to list; the times are inclusive Unix ms bounds on creation.
#[derive(Debug, Default)]
pub struct TaskFilter<'a> {
    pub status: Option<&'a str>,
    pub r#type: Option<&'a str>,
    pub from: Option<i64>,
    pub to: Option<i64>,
}

/// Matching tasks, newest first, and how many match in all.
pub async fn list_tasks(
    pool: &PgPool,
    tenant_id: &str,
    filter: &TaskFilter<'_>,
    limit: i64,
    offset: i64,
) -> Result<(Vec<TaskRow>, i64), sqlx::Error> {
    macro_rules! matching {
        ($select:literal, $rest:literal) => {
            concat!(
                $select,
                " FROM task.tasks WHERE tenant_id = $1
                   AND ($2::text IS NULL OR status = $2) AND ($3::text IS NULL OR type = $3)
                   AND ($4::bigint IS NULL OR created_at >= $4)
                   AND ($5::bigint IS NULL OR created_at <= $5) ",
                $rest
            )
        };
    }
    let total: i64 = sqlx::query_scalar(matching!("SELECT COUNT(*)", ""))
        .bind(tenant_id)
        .bind(filter.status)
        .bind(filter.r#type)
        .bind(filter.from)
        .bind(filter.to)
        .fetch_one(pool)
        .await?;
    let rows = sqlx::query_as::<_, TaskRow>(matching!(
        "SELECT *",
        "ORDER BY created_at DESC, id DESC LIMIT $6 OFFSET $7"
    ))
    .bind(tenant_id)
    .bind(filter.status)
    .bind(filter.r#type)
    .bind(filter.from)
    .bind(filter.to)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

pub async fn get_task(
    pool: &PgPool,
    id: &str,
    tenant_id: &str,
) -> Result<Option<TaskRow>, sqlx::Error> {
    sqlx::query_as::<_, TaskRow>("SELECT * FROM task.tasks WHERE id = $1 AND tenant_id = $2")
        .bind(id)
        .bind(tenant_id)
        .fetch_optional(pool)
        .await
}

/// How many tasks are waiting to run.
pub async fn count_pending(pool: &PgPool) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar("SELECT count(*) FROM task.tasks WHERE status = 'pending'")
        .fetch_one(pool)
        .await
}

/// Change a task's labels; an empty description clears it. `None` when there
/// is no such task.
pub async fn update_task(
    pool: &PgPool,
    id: &str,
    tenant_id: &str,
    name: Option<&str>,
    r#type: Option<&str>,
    description: Option<&str>,
) -> Result<Option<TaskRow>, sqlx::Error> {
    sqlx::query_as::<_, TaskRow>(
        "UPDATE task.tasks SET
           name = COALESCE($3, name),
           type = COALESCE($4, type),
           description = NULLIF(COALESCE($5, description), '')
         WHERE id = $1 AND tenant_id = $2
         RETURNING *",
    )
    .bind(id)
    .bind(tenant_id)
    .bind(name)
    .bind(r#type)
    .bind(description)
    .fetch_optional(pool)
    .await
}

pub async fn delete_task(pool: &PgPool, id: &str, tenant_id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM task.tasks WHERE id = $1 AND tenant_id = $2")
        .bind(id)
        .bind(tenant_id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}
