//! Chaos engineering storage — `chaos.experiments` and
//! `chaos.experiment_results`, as the TS `ChaosStore` kept them.

use serde::{Deserialize, Serialize};
use sqlx::PgPool;

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ChaosExperimentRow {
    pub id: String,
    pub name: String,
    pub description: String,
    pub status: String,
    pub rules: serde_json::Value,
    pub duration_ms: i64,
    pub steady_state_hypothesis: String,
    pub rollback_on_failure: bool,
    /// Unix ms, as are the times below; 0 when it has not happened.
    pub scheduled_at: i64,
    pub started_at: i64,
    pub completed_at: i64,
    pub tenant_id: String,
    pub created_by: String,
    pub created_at: i64,
}

/// One fault to inject into one target.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FaultRule {
    pub id: String,
    pub name: String,
    pub target_type: String,
    pub target_id: String,
    /// `{ type, … }`; the other fields depend on the type.
    pub fault: serde_json::Value,
    #[serde(default = "always")]
    pub probability: f64,
    #[serde(default = "enabled")]
    pub enabled: bool,
}

fn always() -> f64 {
    1.0
}

fn enabled() -> bool {
    true
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NewExperiment {
    pub name: String,
    pub description: String,
    pub rules: Vec<FaultRule>,
    pub duration_ms: i64,
    pub steady_state_hypothesis: String,
    pub rollback_on_failure: bool,
}

impl Default for NewExperiment {
    fn default() -> Self {
        Self {
            name: String::new(),
            description: String::new(),
            rules: Vec::new(),
            duration_ms: 60_000,
            steady_state_hypothesis: String::new(),
            rollback_on_failure: true,
        }
    }
}

/// Matching experiments, newest first, and how many match in all.
pub async fn list_experiments(
    pool: &PgPool,
    status: Option<&str>,
    limit: i64,
    offset: i64,
) -> Result<(Vec<ChaosExperimentRow>, i64), sqlx::Error> {
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM chaos.experiments WHERE $1::text IS NULL OR status = $1",
    )
    .bind(status)
    .fetch_one(pool)
    .await?;
    let rows = sqlx::query_as::<_, ChaosExperimentRow>(
        "SELECT * FROM chaos.experiments WHERE $1::text IS NULL OR status = $1
         ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3",
    )
    .bind(status)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

pub async fn get_experiment(
    pool: &PgPool,
    id: &str,
) -> Result<Option<ChaosExperimentRow>, sqlx::Error> {
    sqlx::query_as::<_, ChaosExperimentRow>("SELECT * FROM chaos.experiments WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

pub async fn create_experiment(
    pool: &PgPool,
    experiment: &NewExperiment,
    created_by: &str,
) -> Result<ChaosExperimentRow, sqlx::Error> {
    sqlx::query_as::<_, ChaosExperimentRow>(
        "INSERT INTO chaos.experiments (id, name, description, status, rules, duration_ms,
            steady_state_hypothesis, rollback_on_failure, created_by, created_at)
         VALUES ($1, $2, $3, 'draft', $4, $5, $6, $7, $8, $9) RETURNING *",
    )
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(&experiment.name)
    .bind(&experiment.description)
    .bind(sqlx::types::Json(&experiment.rules))
    .bind(experiment.duration_ms)
    .bind(&experiment.steady_state_hypothesis)
    .bind(experiment.rollback_on_failure)
    .bind(created_by)
    .bind(chrono::Utc::now().timestamp_millis())
    .fetch_one(pool)
    .await
}

/// Delete an experiment and its results, which no foreign key ties to it.
pub async fn delete_experiment(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let deleted: i64 = sqlx::query_scalar(
        "WITH gone AS (DELETE FROM chaos.experiments WHERE id = $1 RETURNING id),
              results AS (DELETE FROM chaos.experiment_results WHERE experiment_id = $1)
         SELECT COUNT(*) FROM gone",
    )
    .bind(id)
    .fetch_one(pool)
    .await?;
    Ok(deleted > 0)
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ChaosResultRow {
    pub experiment_id: String,
    pub status: String,
    pub started_at: i64,
    pub completed_at: i64,
    pub duration_ms: i64,
    pub fault_results: serde_json::Value,
    pub steady_state_validated: bool,
    pub summary: String,
    pub metrics: serde_json::Value,
}

/// The runs of an experiment, newest first.
pub async fn list_results(
    pool: &PgPool,
    experiment_id: &str,
) -> Result<Vec<ChaosResultRow>, sqlx::Error> {
    sqlx::query_as::<_, ChaosResultRow>(
        "SELECT * FROM chaos.experiment_results WHERE experiment_id = $1 ORDER BY created_at DESC",
    )
    .bind(experiment_id)
    .fetch_all(pool)
    .await
}
