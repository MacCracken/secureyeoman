//! Experiment storage — A/B tests in `experiment.experiments`.

use serde::Serialize;
use serde_json::Value;
use sqlx::PgPool;

#[derive(Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ExperimentRow {
    pub id: String,
    pub name: String,
    pub description: String,
    pub status: String,
    pub variants: Value,
    pub results: Value,
    pub started_at: Option<i64>,
    pub completed_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// The columns of [`ExperimentRow`]; the shipped table lets the defaulted ones
/// be null.
macro_rules! columns {
    () => {
        "id, name, COALESCE(description, '') AS description, COALESCE(status, 'draft') AS status,
         COALESCE(variants, '[]') AS variants, COALESCE(results, '[]') AS results,
         started_at, completed_at, created_at, updated_at"
    };
}

pub async fn list_experiments(
    pool: &PgPool,
    limit: i64,
    offset: i64,
) -> Result<(Vec<ExperimentRow>, i64), sqlx::Error> {
    let total: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM experiment.experiments")
        .fetch_one(pool)
        .await?;
    let rows = sqlx::query_as::<_, ExperimentRow>(concat!(
        "SELECT ",
        columns!(),
        " FROM experiment.experiments e ORDER BY e.created_at DESC, e.id DESC LIMIT $1 OFFSET $2"
    ))
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

pub async fn get_experiment(pool: &PgPool, id: &str) -> Result<Option<ExperimentRow>, sqlx::Error> {
    sqlx::query_as::<_, ExperimentRow>(concat!(
        "SELECT ",
        columns!(),
        " FROM experiment.experiments WHERE id = $1"
    ))
    .bind(id)
    .fetch_optional(pool)
    .await
}

pub async fn create_experiment(
    pool: &PgPool,
    id: &str,
    name: &str,
    description: &str,
    variants: &Value,
) -> Result<ExperimentRow, sqlx::Error> {
    sqlx::query_as::<_, ExperimentRow>(concat!(
        "INSERT INTO experiment.experiments
             (id, name, description, status, variants, results, created_at, updated_at)
         VALUES ($1, $2, $3, 'draft', $4, '[]', $5, $5)
         RETURNING ",
        columns!()
    ))
    .bind(id)
    .bind(name)
    .bind(description)
    .bind(variants)
    .bind(chrono::Utc::now().timestamp_millis())
    .fetch_one(pool)
    .await
}

pub async fn delete_experiment(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM experiment.experiments WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}

/// Start an experiment that is not running yet; a running one stays as it is.
pub async fn start_experiment(pool: &PgPool, id: &str) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE experiment.experiments SET status = 'running', started_at = $2, updated_at = $2
         WHERE id = $1 AND status IS DISTINCT FROM 'running'",
    )
    .bind(id)
    .bind(chrono::Utc::now().timestamp_millis())
    .execute(pool)
    .await?;
    Ok(())
}

/// Complete a running experiment; any other stays as it is.
pub async fn stop_experiment(pool: &PgPool, id: &str) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE experiment.experiments
         SET status = 'completed', completed_at = $2, updated_at = $2
         WHERE id = $1 AND status = 'running'",
    )
    .bind(id)
    .bind(chrono::Utc::now().timestamp_millis())
    .execute(pool)
    .await?;
    Ok(())
}
