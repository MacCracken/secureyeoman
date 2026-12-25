//! Report storage — generated audit reports via PostgreSQL. TS kept them in
//! memory, so a restart lost them.

use serde::Serialize;
use sqlx::PgPool;

/// A report without its content, serialized as the TS `AuditReport`.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ReportRow {
    pub id: String,
    pub title: String,
    pub format: String,
    pub generated_at: i64,
    pub entry_count: i32,
    pub size_bytes: i64,
}

macro_rules! summary_columns {
    () => {
        "id, title, format, generated_at, entry_count, octet_length(content)::bigint AS size_bytes"
    };
}

/// Reports, newest first, and the total.
pub async fn list_reports(
    pool: &PgPool,
    limit: i64,
    offset: i64,
) -> Result<(Vec<ReportRow>, i64), sqlx::Error> {
    let total: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM reports.reports")
        .fetch_one(pool)
        .await?;
    let rows = sqlx::query_as::<_, ReportRow>(concat!(
        "SELECT ",
        summary_columns!(),
        " FROM reports.reports ORDER BY generated_at DESC, id DESC LIMIT $1 OFFSET $2"
    ))
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

pub async fn get_report(pool: &PgPool, id: &str) -> Result<Option<ReportRow>, sqlx::Error> {
    sqlx::query_as::<_, ReportRow>(concat!(
        "SELECT ",
        summary_columns!(),
        " FROM reports.reports WHERE id = $1"
    ))
    .bind(id)
    .fetch_optional(pool)
    .await
}

/// A report's format and content.
pub async fn report_content(
    pool: &PgPool,
    id: &str,
) -> Result<Option<(String, String)>, sqlx::Error> {
    sqlx::query_as("SELECT format, content FROM reports.reports WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

pub struct NewReport<'a> {
    pub title: &'a str,
    pub format: &'a str,
    pub generated_at: i64,
    pub entry_count: i32,
    pub content: &'a str,
    pub created_by: Option<&'a str>,
}

pub async fn create_report(
    pool: &PgPool,
    report: &NewReport<'_>,
) -> Result<ReportRow, sqlx::Error> {
    sqlx::query_as::<_, ReportRow>(concat!(
        "INSERT INTO reports.reports
           (id, title, format, generated_at, entry_count, content, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ",
        summary_columns!()
    ))
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(report.title)
    .bind(report.format)
    .bind(report.generated_at)
    .bind(report.entry_count)
    .bind(report.content)
    .bind(report.created_by)
    .fetch_one(pool)
    .await
}

/// A task as a report lists it.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct TaskLine {
    pub id: String,
    pub name: String,
    pub r#type: String,
    pub status: String,
    pub created_at: i64,
}

/// The newest tasks.
pub async fn list_tasks(pool: &PgPool, limit: i64) -> Result<Vec<TaskLine>, sqlx::Error> {
    sqlx::query_as::<_, TaskLine>(
        "SELECT id, name, type, status, created_at FROM task.tasks
         ORDER BY created_at DESC LIMIT $1",
    )
    .bind(limit)
    .fetch_all(pool)
    .await
}
