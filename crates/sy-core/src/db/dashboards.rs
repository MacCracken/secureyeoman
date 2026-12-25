//! Custom dashboard storage — `dashboard.custom_dashboards`.

use serde::{Deserialize, Serialize};
use sqlx::PgPool;

/// A dashboard as the shared `CustomDashboard`.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct DashboardRow {
    pub id: String,
    pub name: String,
    pub description: String,
    pub widgets: serde_json::Value,
    pub is_default: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

/// What a create or an update names; an update leaves the rest as it is.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DashboardFields {
    pub name: Option<String>,
    pub description: Option<String>,
    pub widgets: Option<Vec<serde_json::Value>>,
    pub is_default: Option<bool>,
}

/// The columns of a [`DashboardRow`]; those the schema lets be NULL read as
/// their defaults.
macro_rules! dashboard {
    ($before:literal, $after:literal) => {
        concat!(
            $before,
            " id, name, COALESCE(description, '') AS description,
              COALESCE(widgets, '[]'::jsonb) AS widgets,
              COALESCE(is_default, false) AS is_default, created_at, updated_at ",
            $after
        )
    };
}

/// A page, newest first, and how many there are.
pub async fn list_dashboards(
    pool: &PgPool,
    limit: i64,
    offset: i64,
) -> Result<(Vec<DashboardRow>, i64), sqlx::Error> {
    let total: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM dashboard.custom_dashboards")
        .fetch_one(pool)
        .await?;
    let rows = sqlx::query_as::<_, DashboardRow>(dashboard!(
        "SELECT",
        "FROM dashboard.custom_dashboards ORDER BY created_at DESC, id DESC LIMIT $1 OFFSET $2"
    ))
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

pub async fn get_dashboard(pool: &PgPool, id: &str) -> Result<Option<DashboardRow>, sqlx::Error> {
    sqlx::query_as::<_, DashboardRow>(dashboard!(
        "SELECT",
        "FROM dashboard.custom_dashboards WHERE id = $1"
    ))
    .bind(id)
    .fetch_optional(pool)
    .await
}

pub async fn create_dashboard(
    pool: &PgPool,
    fields: &DashboardFields,
) -> Result<DashboardRow, sqlx::Error> {
    sqlx::query_as::<_, DashboardRow>(dashboard!(
        "INSERT INTO dashboard.custom_dashboards
           (id, name, description, widgets, is_default, created_at, updated_at)
         VALUES ($1, $2, COALESCE($3, ''), COALESCE($4, '[]'::jsonb), COALESCE($5, false), $6, $6)
         RETURNING",
        ""
    ))
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(&fields.name)
    .bind(&fields.description)
    .bind(fields.widgets.as_ref().map(sqlx::types::Json))
    .bind(fields.is_default)
    .bind(chrono::Utc::now().timestamp_millis())
    .fetch_one(pool)
    .await
}

pub async fn update_dashboard(
    pool: &PgPool,
    id: &str,
    fields: &DashboardFields,
) -> Result<Option<DashboardRow>, sqlx::Error> {
    sqlx::query_as::<_, DashboardRow>(dashboard!(
        "UPDATE dashboard.custom_dashboards SET
           name = COALESCE($2, name), description = COALESCE($3, description),
           widgets = COALESCE($4, widgets), is_default = COALESCE($5, is_default), updated_at = $6
         WHERE id = $1 RETURNING",
        ""
    ))
    .bind(id)
    .bind(&fields.name)
    .bind(&fields.description)
    .bind(fields.widgets.as_ref().map(sqlx::types::Json))
    .bind(fields.is_default)
    .bind(chrono::Utc::now().timestamp_millis())
    .fetch_optional(pool)
    .await
}

pub async fn delete_dashboard(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM dashboard.custom_dashboards WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}
