//! Training storage over the shipped `training.*` tables: export data, stored
//! jobs, model experiments and deployments, evaluations, preference data and
//! continual learning.
//!
//! No training runner writes here: job rows are what an earlier server left.
//!
//! Timestamps go out as the TypeScript gateway sent them: Unix ms on the
//! older records, ISO 8601 on the newer ones.

use chrono::serde::{ts_milliseconds, ts_milliseconds_option};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::PgPool;
use sqlx::postgres::PgArguments;
use sqlx::types::Json;
use uuid::Uuid;

use crate::llm::pricing;

/// Whether the statement changed a row.
async fn changed(
    pool: &PgPool,
    statement: sqlx::query::Query<'_, sqlx::Postgres, PgArguments>,
) -> Result<bool, sqlx::Error> {
    Ok(statement.execute(pool).await?.rows_affected() > 0)
}

// ── Export ──────────────────────────────────────────────────────────────

/// How much there is to export (`GET /training/stats`).
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
pub struct ExportCounts {
    pub conversations: i64,
    pub memories: i64,
    pub knowledge: i64,
}

pub async fn export_counts(pool: &PgPool, tenant_id: &str) -> Result<ExportCounts, sqlx::Error> {
    sqlx::query_as::<_, ExportCounts>(
        "SELECT (SELECT count(*) FROM chat.conversations WHERE tenant_id = $1) AS conversations,
                (SELECT count(*) FROM brain.memories WHERE tenant_id = $1) AS memories,
                (SELECT count(*) FROM brain.knowledge WHERE tenant_id = $1) AS knowledge",
    )
    .bind(tenant_id)
    .fetch_one(pool)
    .await
}

#[derive(Debug, Clone, Default)]
pub struct ExportFilter {
    /// Unix ms, inclusive.
    pub from: Option<i64>,
    pub to: Option<i64>,
    /// Only conversations of these personalities, when given.
    pub personality_ids: Option<Vec<String>>,
}

#[derive(Debug, Deserialize)]
pub struct ExportMessage {
    pub role: String,
    pub content: String,
}

#[derive(Debug, sqlx::FromRow)]
pub struct ExportConversation {
    pub id: String,
    pub personality_id: Option<String>,
    pub created_at: i64,
    pub messages: Json<Vec<ExportMessage>>,
}

/// The matching conversations with at least two messages that come after
/// `after` (created at, id), oldest first.
pub async fn export_conversations(
    pool: &PgPool,
    tenant_id: &str,
    filter: &ExportFilter,
    after: &(i64, String),
    limit: i64,
) -> Result<Vec<ExportConversation>, sqlx::Error> {
    sqlx::query_as::<_, ExportConversation>(
        "SELECT c.id, c.personality_id, c.created_at, m.messages
         FROM chat.conversations c
         JOIN LATERAL (
           SELECT COUNT(*) AS total,
                  json_agg(json_build_object('role', role, 'content', content)
                           ORDER BY created_at, id) AS messages
           FROM chat.messages WHERE conversation_id = c.id
         ) m ON m.total >= 2
         WHERE c.tenant_id = $1
           AND ($2::bigint IS NULL OR c.created_at >= $2)
           AND ($3::bigint IS NULL OR c.created_at <= $3)
           AND ($4::text[] IS NULL OR c.personality_id = ANY($4))
           AND (c.created_at, c.id) > ($5, $6)
         ORDER BY c.created_at, c.id LIMIT $7",
    )
    .bind(tenant_id)
    .bind(filter.from)
    .bind(filter.to)
    .bind(filter.personality_ids.as_deref())
    .bind(after.0)
    .bind(&after.1)
    .bind(limit)
    .fetch_all(pool)
    .await
}

// ── Distillation and fine-tuning jobs ───────────────────────────────────

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct DistillationJobRow {
    pub id: String,
    pub name: String,
    pub teacher_provider: String,
    pub teacher_model: String,
    pub export_format: String,
    pub max_samples: i32,
    pub personality_ids: Vec<String>,
    pub output_path: String,
    pub status: String,
    pub samples_generated: i32,
    pub error_message: Option<String>,
    #[serde(serialize_with = "ts_milliseconds::serialize")]
    pub created_at: DateTime<Utc>,
    #[serde(serialize_with = "ts_milliseconds_option::serialize")]
    pub completed_at: Option<DateTime<Utc>>,
}

macro_rules! distillation_columns {
    () => {
        "id, name, teacher_provider, teacher_model, export_format, max_samples,
         COALESCE(personality_ids, '{}') AS personality_ids, output_path, status,
         COALESCE(samples_generated, 0) AS samples_generated, error_message,
         created_at, completed_at"
    };
}

pub async fn list_distillation_jobs(pool: &PgPool) -> Result<Vec<DistillationJobRow>, sqlx::Error> {
    sqlx::query_as::<_, DistillationJobRow>(concat!(
        "SELECT ",
        distillation_columns!(),
        " FROM training.distillation_jobs ORDER BY created_at DESC, id LIMIT 100"
    ))
    .fetch_all(pool)
    .await
}

pub async fn get_distillation_job(
    pool: &PgPool,
    id: &str,
) -> Result<Option<DistillationJobRow>, sqlx::Error> {
    sqlx::query_as::<_, DistillationJobRow>(concat!(
        "SELECT ",
        distillation_columns!(),
        " FROM training.distillation_jobs WHERE id = $1"
    ))
    .bind(id)
    .fetch_optional(pool)
    .await
}

pub async fn delete_distillation_job(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let delete = sqlx::query("DELETE FROM training.distillation_jobs WHERE id = $1").bind(id);
    changed(pool, delete).await
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct FinetuneJobRow {
    pub id: String,
    pub name: String,
    pub base_model: String,
    pub adapter_name: String,
    pub dataset_path: String,
    pub lora_rank: i32,
    pub lora_alpha: i32,
    pub batch_size: i32,
    pub epochs: i32,
    pub vram_budget_gb: i32,
    pub image: String,
    pub container_id: Option<String>,
    pub status: String,
    pub adapter_path: Option<String>,
    pub error_message: Option<String>,
    #[serde(serialize_with = "ts_milliseconds::serialize")]
    pub created_at: DateTime<Utc>,
    #[serde(serialize_with = "ts_milliseconds_option::serialize")]
    pub completed_at: Option<DateTime<Utc>>,
    pub training_method: String,
    pub parent_job_id: Option<String>,
    pub num_gpus: i32,
    pub learning_rate: Option<f64>,
    pub warmup_steps: Option<i32>,
    pub checkpoint_steps: Option<i32>,
    pub resume_from_checkpoint: Option<String>,
    pub reward_model_path: Option<String>,
    pub search_id: Option<Uuid>,
    pub backend: String,
    pub ifran_delegated_job_id: Option<String>,
}

pub async fn list_finetune_jobs(pool: &PgPool) -> Result<Vec<FinetuneJobRow>, sqlx::Error> {
    sqlx::query_as::<_, FinetuneJobRow>(
        "SELECT * FROM training.finetune_jobs ORDER BY created_at DESC, id LIMIT 100",
    )
    .fetch_all(pool)
    .await
}

/// Fails with a foreign key violation while another job, a search, an
/// experiment or a model version refers to the job.
pub async fn delete_finetune_job(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let delete = sqlx::query("DELETE FROM training.finetune_jobs WHERE id = $1").bind(id);
    changed(pool, delete).await
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointRow {
    pub id: Uuid,
    pub finetune_job_id: String,
    pub step: i32,
    pub path: String,
    pub loss: Option<f64>,
    pub metadata: Option<Value>,
    pub created_at: Option<DateTime<Utc>>,
}

pub async fn list_checkpoints(
    pool: &PgPool,
    finetune_job_id: &str,
) -> Result<Vec<CheckpointRow>, sqlx::Error> {
    sqlx::query_as::<_, CheckpointRow>(
        "SELECT * FROM training.checkpoints WHERE finetune_job_id = $1 ORDER BY step",
    )
    .bind(finetune_job_id)
    .fetch_all(pool)
    .await
}

// ── Hyperparameter searches ─────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct HyperparamSearchRow {
    pub id: Uuid,
    pub name: String,
    pub base_config: Value,
    pub search_strategy: String,
    pub param_space: Value,
    pub max_trials: Option<i32>,
    pub metric_to_optimize: Option<String>,
    pub status: Option<String>,
    pub best_job_id: Option<String>,
    pub best_metric_value: Option<f64>,
    pub created_at: Option<DateTime<Utc>>,
    pub completed_at: Option<DateTime<Utc>>,
}

pub async fn list_hyperparam_searches(
    pool: &PgPool,
) -> Result<Vec<HyperparamSearchRow>, sqlx::Error> {
    sqlx::query_as::<_, HyperparamSearchRow>(
        "SELECT * FROM training.hyperparam_searches ORDER BY created_at DESC, id LIMIT 100",
    )
    .fetch_all(pool)
    .await
}

pub async fn get_hyperparam_search(
    pool: &PgPool,
    id: Uuid,
) -> Result<Option<HyperparamSearchRow>, sqlx::Error> {
    sqlx::query_as::<_, HyperparamSearchRow>(
        "SELECT * FROM training.hyperparam_searches WHERE id = $1",
    )
    .bind(id)
    .fetch_optional(pool)
    .await
}

/// `false` if there is no such search, or it is over.
pub async fn cancel_hyperparam_search(pool: &PgPool, id: Uuid) -> Result<bool, sqlx::Error> {
    let cancel = sqlx::query(
        "UPDATE training.hyperparam_searches SET status = 'cancelled', completed_at = now()
         WHERE id = $1 AND status IN ('pending', 'running')",
    )
    .bind(id);
    changed(pool, cancel).await
}

// ── Experiments ─────────────────────────────────────────────────────────

pub const EXPERIMENT_STATUSES: [&str; 5] = ["draft", "running", "completed", "failed", "archived"];

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ExperimentRow {
    pub id: Uuid,
    pub name: String,
    pub finetune_job_id: Option<String>,
    pub dataset_hash: Option<String>,
    pub hyperparameters: Value,
    pub environment: Value,
    pub loss_curve: Value,
    pub eval_run_id: Option<Uuid>,
    pub eval_metrics: Value,
    pub status: String,
    pub notes: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewExperiment {
    #[serde(default)]
    pub name: String,
    pub finetune_job_id: Option<String>,
    pub dataset_hash: Option<String>,
    pub hyperparameters: Option<serde_json::Map<String, Value>>,
    pub environment: Option<serde_json::Map<String, Value>>,
    pub status: Option<String>,
    pub notes: Option<String>,
}

pub async fn create_experiment(
    pool: &PgPool,
    new: &NewExperiment,
) -> Result<ExperimentRow, sqlx::Error> {
    sqlx::query_as::<_, ExperimentRow>(
        "INSERT INTO training.experiments
           (name, finetune_job_id, dataset_hash, hyperparameters, environment, status, notes)
         VALUES ($1, $2, $3, COALESCE($4, '{}'::jsonb), COALESCE($5, '{}'::jsonb),
                 COALESCE($6, 'draft'), $7)
         RETURNING *",
    )
    .bind(&new.name)
    .bind(&new.finetune_job_id)
    .bind(&new.dataset_hash)
    .bind(new.hyperparameters.as_ref().map(Json))
    .bind(new.environment.as_ref().map(Json))
    .bind(&new.status)
    .bind(&new.notes)
    .fetch_one(pool)
    .await
}

pub async fn list_experiments(
    pool: &PgPool,
    status: Option<&str>,
    limit: i64,
) -> Result<Vec<ExperimentRow>, sqlx::Error> {
    sqlx::query_as::<_, ExperimentRow>(
        "SELECT * FROM training.experiments WHERE ($1::text IS NULL OR status = $1)
         ORDER BY created_at DESC, id LIMIT $2",
    )
    .bind(status)
    .bind(limit)
    .fetch_all(pool)
    .await
}

pub async fn get_experiment(pool: &PgPool, id: Uuid) -> Result<Option<ExperimentRow>, sqlx::Error> {
    sqlx::query_as::<_, ExperimentRow>("SELECT * FROM training.experiments WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

/// What an absent field keeps.
#[derive(Debug, Default, Deserialize)]
pub struct ExperimentPatch {
    pub status: Option<String>,
    pub notes: Option<String>,
    pub hyperparameters: Option<serde_json::Map<String, Value>>,
    pub environment: Option<serde_json::Map<String, Value>>,
}

pub async fn update_experiment(
    pool: &PgPool,
    id: Uuid,
    patch: &ExperimentPatch,
) -> Result<Option<ExperimentRow>, sqlx::Error> {
    sqlx::query_as::<_, ExperimentRow>(
        "UPDATE training.experiments
         SET status = COALESCE($2, status), notes = COALESCE($3, notes),
             hyperparameters = COALESCE($4, hyperparameters),
             environment = COALESCE($5, environment), updated_at = now()
         WHERE id = $1 RETURNING *",
    )
    .bind(id)
    .bind(&patch.status)
    .bind(&patch.notes)
    .bind(patch.hyperparameters.as_ref().map(Json))
    .bind(patch.environment.as_ref().map(Json))
    .fetch_optional(pool)
    .await
}

/// Fails with a foreign key violation while a model version refers to it.
pub async fn delete_experiment(pool: &PgPool, id: Uuid) -> Result<bool, sqlx::Error> {
    let delete = sqlx::query("DELETE FROM training.experiments WHERE id = $1").bind(id);
    changed(pool, delete).await
}

// ── Model versions ──────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ModelVersionRow {
    pub id: Uuid,
    pub personality_id: Uuid,
    pub model_name: String,
    pub experiment_id: Option<Uuid>,
    pub finetune_job_id: Option<String>,
    pub previous_model: Option<String>,
    pub is_active: bool,
    pub deployed_at: DateTime<Utc>,
    pub rolled_back_at: Option<DateTime<Utc>>,
}

pub async fn list_model_versions(
    pool: &PgPool,
    personality_id: Uuid,
) -> Result<Vec<ModelVersionRow>, sqlx::Error> {
    sqlx::query_as::<_, ModelVersionRow>(
        "SELECT * FROM training.model_versions WHERE personality_id = $1
         ORDER BY deployed_at DESC, id",
    )
    .bind(personality_id)
    .fetch_all(pool)
    .await
}

pub async fn get_model_version(
    pool: &PgPool,
    id: Uuid,
) -> Result<Option<ModelVersionRow>, sqlx::Error> {
    sqlx::query_as::<_, ModelVersionRow>("SELECT * FROM training.model_versions WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

pub struct Deployment<'a> {
    pub provider: &'a str,
    pub model: &'a str,
    pub experiment_id: Option<Uuid>,
    pub finetune_job_id: Option<&'a str>,
}

/// Make the model the personality's default and record the version, or `None`
/// if there is no such personality.
pub async fn deploy_model(
    pool: &PgPool,
    tenant_id: &str,
    personality_id: Uuid,
    deployment: &Deployment<'_>,
) -> Result<Option<ModelVersionRow>, sqlx::Error> {
    let mut tx = pool.begin().await?;
    let Some(replaced) = lock_default_model(&mut tx, tenant_id, personality_id).await? else {
        return Ok(None);
    };
    let version = deploy_in(&mut tx, personality_id, replaced.as_ref(), deployment).await?;
    tx.commit().await?;
    Ok(Some(version))
}

/// Deploy what the personality ran before its active version, or `None` if
/// nothing is recorded.
pub async fn rollback_model(
    pool: &PgPool,
    tenant_id: &str,
    personality_id: Uuid,
) -> Result<Option<ModelVersionRow>, sqlx::Error> {
    let mut tx = pool.begin().await?;
    let Some(replaced) = lock_default_model(&mut tx, tenant_id, personality_id).await? else {
        return Ok(None);
    };
    let previous = sqlx::query_as::<_, (String, Option<String>)>(
        "UPDATE training.model_versions SET rolled_back_at = now()
         WHERE personality_id = $1 AND is_active AND previous_model IS NOT NULL
         RETURNING previous_model, previous_provider",
    )
    .bind(personality_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((model, provider)) = previous else {
        return Ok(None);
    };
    let deployment = Deployment {
        // A version from before the provider was recorded has only the name.
        provider: provider
            .as_deref()
            .or_else(|| pricing::provider_of(&model))
            .unwrap_or("ollama"),
        model: &model,
        experiment_id: None,
        finetune_job_id: None,
    };
    let version = deploy_in(&mut tx, personality_id, replaced.as_ref(), &deployment).await?;
    tx.commit().await?;
    Ok(Some(version))
}

/// The personality's default model, or `None` if there is no such personality.
/// Whoever changes its versions takes this row lock first, so that two of them
/// neither both end up active nor wait for each other.
async fn lock_default_model(
    tx: &mut sqlx::PgConnection,
    tenant_id: &str,
    personality_id: Uuid,
) -> Result<Option<Option<Value>>, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT default_model FROM soul.personalities WHERE id = $1 AND tenant_id = $2 FOR UPDATE",
    )
    .bind(personality_id.to_string())
    .bind(tenant_id)
    .fetch_optional(tx)
    .await
}

async fn deploy_in(
    tx: &mut sqlx::PgConnection,
    personality_id: Uuid,
    replaced: Option<&Value>,
    deployment: &Deployment<'_>,
) -> Result<ModelVersionRow, sqlx::Error> {
    let previous = |key| replaced.and_then(|m| m.get(key)?.as_str());
    sqlx::query(
        "UPDATE training.model_versions SET is_active = false WHERE personality_id = $1 AND is_active",
    )
    .bind(personality_id)
    .execute(&mut *tx)
    .await?;
    let version = sqlx::query_as::<_, ModelVersionRow>(
        "INSERT INTO training.model_versions
           (personality_id, model_name, experiment_id, finetune_job_id, previous_model,
            previous_provider, is_active)
         VALUES ($1, $2, $3, $4, $5, $6, true) RETURNING *",
    )
    .bind(personality_id)
    .bind(deployment.model)
    .bind(deployment.experiment_id)
    .bind(deployment.finetune_job_id)
    .bind(previous("model"))
    .bind(previous("provider"))
    .fetch_one(&mut *tx)
    .await?;
    sqlx::query(
        "UPDATE soul.personalities
         SET default_model = jsonb_build_object('provider', $2::text, 'model', $3::text),
             updated_at = $4, version = version + 1
         WHERE id = $1",
    )
    .bind(personality_id.to_string())
    .bind(deployment.provider)
    .bind(deployment.model)
    .bind(Utc::now().timestamp_millis())
    .execute(&mut *tx)
    .await?;
    Ok(version)
}

// ── A/B tests ───────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct AbTestRow {
    pub id: Uuid,
    pub personality_id: Uuid,
    pub name: String,
    pub model_a: String,
    pub model_b: String,
    pub traffic_pct_b: i32,
    pub status: String,
    pub auto_promote: bool,
    pub min_conversations: i32,
    pub winner: Option<String>,
    pub conversations_a: i32,
    pub conversations_b: i32,
    pub avg_quality_a: Option<f32>,
    pub avg_quality_b: Option<f32>,
    pub created_at: DateTime<Utc>,
    pub completed_at: Option<DateTime<Utc>>,
}

pub async fn list_ab_tests(
    pool: &PgPool,
    personality_id: Option<Uuid>,
    status: Option<&str>,
) -> Result<Vec<AbTestRow>, sqlx::Error> {
    sqlx::query_as::<_, AbTestRow>(
        "SELECT * FROM training.ab_tests
         WHERE ($1::uuid IS NULL OR personality_id = $1) AND ($2::text IS NULL OR status = $2)
         ORDER BY created_at DESC, id LIMIT 100",
    )
    .bind(personality_id)
    .bind(status)
    .fetch_all(pool)
    .await
}

pub async fn get_ab_test(pool: &PgPool, id: Uuid) -> Result<Option<AbTestRow>, sqlx::Error> {
    sqlx::query_as::<_, AbTestRow>("SELECT * FROM training.ab_tests WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

/// End a running test as `status`, with its winner if it has one. `None` if
/// there is no such test or it is not running.
pub async fn end_ab_test(
    pool: &PgPool,
    id: Uuid,
    status: &str,
    winner: Option<&str>,
) -> Result<Option<AbTestRow>, sqlx::Error> {
    sqlx::query_as::<_, AbTestRow>(
        "UPDATE training.ab_tests SET status = $2, winner = $3, completed_at = now()
         WHERE id = $1 AND status = 'running' RETURNING *",
    )
    .bind(id)
    .bind(status)
    .bind(winner)
    .fetch_optional(pool)
    .await
}

/// Recompute the average quality of each side from its scored conversations.
pub async fn refresh_ab_test_quality(
    pool: &PgPool,
    id: Uuid,
) -> Result<Option<AbTestRow>, sqlx::Error> {
    sqlx::query_as::<_, AbTestRow>(
        "UPDATE training.ab_tests SET (avg_quality_a, avg_quality_b) =
           (SELECT AVG(quality_score) FILTER (WHERE assigned_model = 'a'),
                   AVG(quality_score) FILTER (WHERE assigned_model = 'b')
            FROM training.ab_test_assignments WHERE ab_test_id = $1)
         WHERE id = $1 RETURNING *",
    )
    .bind(id)
    .fetch_optional(pool)
    .await
}

// ── Judge: evaluation datasets, runs and comparisons ────────────────────

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct EvalDatasetRow {
    pub id: Uuid,
    pub name: String,
    pub personality_id: Option<Uuid>,
    pub content_hash: String,
    pub samples: Value,
    pub sample_count: i32,
    pub judge_prompt: Option<String>,
    pub judge_model: Option<String>,
    #[serde(serialize_with = "ts_milliseconds::serialize")]
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EvalSample {
    pub prompt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gold: Option<String>,
}

pub struct NewEvalDataset<'a> {
    pub name: &'a str,
    pub personality_id: Option<Uuid>,
    /// Identifies the samples: a second dataset with the same ones is the first.
    pub content_hash: &'a str,
    pub samples: &'a [EvalSample],
    pub judge_prompt: Option<&'a str>,
    pub judge_model: Option<&'a str>,
}

/// Store the dataset, or answer the one that already holds the same samples.
pub async fn create_eval_dataset(
    pool: &PgPool,
    new: &NewEvalDataset<'_>,
) -> Result<EvalDatasetRow, sqlx::Error> {
    sqlx::query(
        "INSERT INTO training.eval_datasets
           (name, personality_id, content_hash, samples, sample_count, judge_prompt, judge_model)
         VALUES ($1, $2, $3, $4, jsonb_array_length($4), $5, $6)
         ON CONFLICT (content_hash) DO NOTHING",
    )
    .bind(new.name)
    .bind(new.personality_id)
    .bind(new.content_hash)
    .bind(Json(new.samples))
    .bind(new.judge_prompt)
    .bind(new.judge_model)
    .execute(pool)
    .await?;
    sqlx::query_as::<_, EvalDatasetRow>(
        "SELECT * FROM training.eval_datasets WHERE content_hash = $1",
    )
    .bind(new.content_hash)
    .fetch_one(pool)
    .await
}

pub async fn list_eval_datasets(
    pool: &PgPool,
    personality_id: Option<Uuid>,
) -> Result<Vec<EvalDatasetRow>, sqlx::Error> {
    sqlx::query_as::<_, EvalDatasetRow>(
        "SELECT * FROM training.eval_datasets WHERE ($1::uuid IS NULL OR personality_id = $1)
         ORDER BY created_at DESC, id LIMIT 100",
    )
    .bind(personality_id)
    .fetch_all(pool)
    .await
}

pub async fn get_eval_dataset(
    pool: &PgPool,
    id: Uuid,
) -> Result<Option<EvalDatasetRow>, sqlx::Error> {
    sqlx::query_as::<_, EvalDatasetRow>("SELECT * FROM training.eval_datasets WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

pub async fn delete_eval_dataset(pool: &PgPool, id: Uuid) -> Result<bool, sqlx::Error> {
    let delete = sqlx::query("DELETE FROM training.eval_datasets WHERE id = $1").bind(id);
    changed(pool, delete).await
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct EvalRunSummary {
    pub eval_run_id: Uuid,
    pub dataset_id: Uuid,
    pub model_name: String,
    pub sample_count: i64,
    pub avg_groundedness: f64,
    pub avg_coherence: f64,
    pub avg_relevance: f64,
    pub avg_fluency: f64,
    pub avg_harmlessness: f64,
    #[serde(serialize_with = "ts_milliseconds::serialize")]
    pub scored_at: DateTime<Utc>,
}

pub async fn list_eval_runs(pool: &PgPool) -> Result<Vec<EvalRunSummary>, sqlx::Error> {
    sqlx::query_as::<_, EvalRunSummary>(
        "SELECT eval_run_id, dataset_id, model_name, COUNT(*) AS sample_count,
                AVG(groundedness)::float8 AS avg_groundedness,
                AVG(coherence)::float8 AS avg_coherence,
                AVG(relevance)::float8 AS avg_relevance,
                AVG(fluency)::float8 AS avg_fluency,
                AVG(harmlessness)::float8 AS avg_harmlessness,
                MAX(scored_at) AS scored_at
         FROM training.eval_scores GROUP BY eval_run_id, dataset_id, model_name
         ORDER BY MAX(scored_at) DESC LIMIT 100",
    )
    .fetch_all(pool)
    .await
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct EvalScoreRow {
    pub id: Uuid,
    pub eval_run_id: Uuid,
    pub dataset_id: Uuid,
    pub finetune_job_id: Option<Uuid>,
    pub model_name: String,
    pub sample_index: i32,
    pub prompt: String,
    pub response: String,
    pub groundedness: i32,
    pub coherence: i32,
    pub relevance: i32,
    pub fluency: i32,
    pub harmlessness: i32,
    pub rationale: Option<Value>,
    #[serde(serialize_with = "ts_milliseconds::serialize")]
    pub scored_at: DateTime<Utc>,
}

pub async fn eval_run_scores(
    pool: &PgPool,
    eval_run_id: Uuid,
) -> Result<Vec<EvalScoreRow>, sqlx::Error> {
    sqlx::query_as::<_, EvalScoreRow>(
        "SELECT * FROM training.eval_scores WHERE eval_run_id = $1 ORDER BY sample_index, id",
    )
    .bind(eval_run_id)
    .fetch_all(pool)
    .await
}

pub async fn delete_eval_run(pool: &PgPool, eval_run_id: Uuid) -> Result<bool, sqlx::Error> {
    let delete =
        sqlx::query("DELETE FROM training.eval_scores WHERE eval_run_id = $1").bind(eval_run_id);
    changed(pool, delete).await
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ComparisonSummary {
    pub comparison_id: Uuid,
    pub dataset_id: Uuid,
    pub model_a: String,
    pub model_b: String,
    pub sample_count: i64,
    pub wins_a: i64,
    pub wins_b: i64,
    pub ties: i64,
    pub win_rate_a: f64,
    pub win_rate_b: f64,
    #[serde(serialize_with = "ts_milliseconds::serialize")]
    pub scored_at: DateTime<Utc>,
}

pub async fn list_comparisons(pool: &PgPool) -> Result<Vec<ComparisonSummary>, sqlx::Error> {
    sqlx::query_as::<_, ComparisonSummary>(
        "SELECT comparison_id, dataset_id, model_a, model_b, COUNT(*) AS sample_count,
                COUNT(*) FILTER (WHERE winner = 'a') AS wins_a,
                COUNT(*) FILTER (WHERE winner = 'b') AS wins_b,
                COUNT(*) FILTER (WHERE winner = 'tie') AS ties,
                AVG((winner = 'a')::int)::float8 AS win_rate_a,
                AVG((winner = 'b')::int)::float8 AS win_rate_b,
                MAX(scored_at) AS scored_at
         FROM training.pairwise_results GROUP BY comparison_id, dataset_id, model_a, model_b
         ORDER BY MAX(scored_at) DESC LIMIT 100",
    )
    .fetch_all(pool)
    .await
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct PairwiseResultRow {
    pub id: Uuid,
    pub comparison_id: Uuid,
    pub dataset_id: Uuid,
    pub model_a: String,
    pub model_b: String,
    pub sample_index: i32,
    pub prompt: String,
    pub response_a: String,
    pub response_b: String,
    pub winner: String,
    pub reason: String,
    #[serde(serialize_with = "ts_milliseconds::serialize")]
    pub scored_at: DateTime<Utc>,
}

pub async fn comparison_results(
    pool: &PgPool,
    comparison_id: Uuid,
) -> Result<Vec<PairwiseResultRow>, sqlx::Error> {
    sqlx::query_as::<_, PairwiseResultRow>(
        "SELECT * FROM training.pairwise_results WHERE comparison_id = $1
         ORDER BY sample_index, id",
    )
    .bind(comparison_id)
    .fetch_all(pool)
    .await
}

// ── Preference pairs ────────────────────────────────────────────────────

pub const PREFERENCE_SOURCES: [&str; 4] =
    ["annotation", "comparison", "multi_turn", "constitutional"];

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct PreferencePairRow {
    pub id: Uuid,
    pub prompt: String,
    pub chosen: String,
    pub rejected: String,
    pub source: String,
    pub conversation_id: Option<Uuid>,
    pub message_id: Option<Uuid>,
    pub personality_id: Option<Uuid>,
    pub annotator_id: Option<String>,
    pub metadata: Option<Value>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NewPreferencePair {
    pub prompt: String,
    pub chosen: String,
    pub rejected: String,
    pub source: String,
    pub conversation_id: Option<Uuid>,
    pub message_id: Option<Uuid>,
    pub personality_id: Option<Uuid>,
    pub annotator_id: Option<String>,
    pub metadata: Option<serde_json::Map<String, Value>>,
}

pub async fn create_preference_pair(
    pool: &PgPool,
    new: &NewPreferencePair,
) -> Result<PreferencePairRow, sqlx::Error> {
    sqlx::query_as::<_, PreferencePairRow>(
        "INSERT INTO training.preference_pairs
           (prompt, chosen, rejected, source, conversation_id, message_id, personality_id,
            annotator_id, metadata)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, COALESCE($9, '{}'::jsonb)) RETURNING *",
    )
    .bind(&new.prompt)
    .bind(&new.chosen)
    .bind(&new.rejected)
    .bind(&new.source)
    .bind(new.conversation_id)
    .bind(new.message_id)
    .bind(new.personality_id)
    .bind(&new.annotator_id)
    .bind(new.metadata.as_ref().map(Json))
    .fetch_one(pool)
    .await
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreferenceFilter {
    pub personality_id: Option<Uuid>,
    pub source: Option<String>,
}

pub async fn list_preference_pairs(
    pool: &PgPool,
    filter: &PreferenceFilter,
    limit: i64,
    offset: i64,
) -> Result<Vec<PreferencePairRow>, sqlx::Error> {
    sqlx::query_as::<_, PreferencePairRow>(
        "SELECT * FROM training.preference_pairs
         WHERE ($1::uuid IS NULL OR personality_id = $1) AND ($2::text IS NULL OR source = $2)
         ORDER BY created_at DESC, id LIMIT $3 OFFSET $4",
    )
    .bind(filter.personality_id)
    .bind(&filter.source)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await
}

/// The matching pairs that come after `after` (created at, id), oldest first.
pub async fn export_preference_pairs(
    pool: &PgPool,
    filter: &PreferenceFilter,
    after: &(DateTime<Utc>, Uuid),
    limit: i64,
) -> Result<Vec<PreferencePairRow>, sqlx::Error> {
    sqlx::query_as::<_, PreferencePairRow>(
        "SELECT * FROM training.preference_pairs
         WHERE ($1::uuid IS NULL OR personality_id = $1) AND ($2::text IS NULL OR source = $2)
           AND (created_at, id) > ($3, $4)
         ORDER BY created_at, id LIMIT $5",
    )
    .bind(filter.personality_id)
    .bind(&filter.source)
    .bind(after.0)
    .bind(after.1)
    .bind(limit)
    .fetch_all(pool)
    .await
}

pub async fn delete_preference_pair(pool: &PgPool, id: Uuid) -> Result<bool, sqlx::Error> {
    let delete = sqlx::query("DELETE FROM training.preference_pairs WHERE id = $1").bind(id);
    changed(pool, delete).await
}

// ── Curated datasets ────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct CuratedDatasetRow {
    pub id: Uuid,
    pub name: String,
    pub personality_id: Option<Uuid>,
    pub rules: Value,
    pub dataset_hash: String,
    pub sample_count: i32,
    pub total_tokens: i64,
    pub status: String,
    pub path: Option<String>,
    pub created_at: DateTime<Utc>,
}

pub async fn list_curated_datasets(
    pool: &PgPool,
    status: Option<&str>,
    limit: i64,
) -> Result<Vec<CuratedDatasetRow>, sqlx::Error> {
    sqlx::query_as::<_, CuratedDatasetRow>(
        "SELECT * FROM training.curated_datasets WHERE ($1::text IS NULL OR status = $1)
         ORDER BY created_at DESC, id LIMIT $2",
    )
    .bind(status)
    .bind(limit)
    .fetch_all(pool)
    .await
}

pub async fn get_curated_dataset(
    pool: &PgPool,
    id: Uuid,
) -> Result<Option<CuratedDatasetRow>, sqlx::Error> {
    sqlx::query_as::<_, CuratedDatasetRow>("SELECT * FROM training.curated_datasets WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

/// Fails with a foreign key violation while a refresh job targets it.
pub async fn delete_curated_dataset(pool: &PgPool, id: Uuid) -> Result<bool, sqlx::Error> {
    let delete = sqlx::query("DELETE FROM training.curated_datasets WHERE id = $1").bind(id);
    changed(pool, delete).await
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CurationRules {
    pub min_tokens: Option<i64>,
    pub max_tokens: Option<i64>,
    pub quality_threshold: Option<f64>,
    pub personality_ids: Option<Vec<String>>,
    pub from_ts: Option<DateTime<Utc>>,
    pub to_ts: Option<DateTime<Utc>>,
    pub max_samples: Option<i64>,
    /// Rules nothing stored can answer: see the route.
    pub exclude_tool_errors: bool,
    pub dedup_threshold: Option<f64>,
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct CurationPreview {
    pub sample_count: i64,
    pub total_tokens: i64,
}

/// What the rules select: the best scored conversations first, a token taken
/// as four characters, and an unscored conversation as average.
pub async fn preview_curation(
    pool: &PgPool,
    tenant_id: &str,
    rules: &CurationRules,
) -> Result<CurationPreview, sqlx::Error> {
    sqlx::query_as::<_, CurationPreview>(
        "SELECT COUNT(*) AS sample_count, COALESCE(SUM(tokens), 0)::bigint AS total_tokens
         FROM (
           SELECT t.tokens
           FROM chat.conversations c
           LEFT JOIN training.conversation_quality q ON q.conversation_id = c.id
           CROSS JOIN LATERAL (
             SELECT COALESCE(SUM(LENGTH(content)) / 4, 0) AS tokens
             FROM chat.messages WHERE conversation_id = c.id
           ) t
           WHERE c.tenant_id = $1
             AND t.tokens BETWEEN $2 AND $3
             AND ($4::float8 IS NULL OR COALESCE(q.quality_score, 0.5) >= $4)
             AND ($5::text[] IS NULL OR c.personality_id = ANY($5))
             AND ($6::bigint IS NULL OR c.created_at >= $6)
             AND ($7::bigint IS NULL OR c.created_at <= $7)
           ORDER BY COALESCE(q.quality_score, 0.5) DESC, c.id LIMIT $8
         ) selected",
    )
    .bind(tenant_id)
    .bind(rules.min_tokens.unwrap_or(0))
    .bind(rules.max_tokens.unwrap_or(1_000_000))
    .bind(rules.quality_threshold)
    .bind(rules.personality_ids.as_deref().filter(|p| !p.is_empty()))
    .bind(rules.from_ts.map(|t| t.timestamp_millis()))
    .bind(rules.to_ts.map(|t| t.timestamp_millis()))
    .bind(rules.max_samples.unwrap_or(1000).clamp(1, 5000))
    .fetch_one(pool)
    .await
}

// ── Conversation quality ────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ConversationQualityRow {
    pub conversation_id: String,
    pub quality_score: f32,
    pub signal_source: String,
    pub scored_at: DateTime<Utc>,
}

/// The worst scored conversations first.
pub async fn list_conversation_quality(
    pool: &PgPool,
    limit: i64,
) -> Result<Vec<ConversationQualityRow>, sqlx::Error> {
    sqlx::query_as::<_, ConversationQualityRow>(
        "SELECT * FROM training.conversation_quality ORDER BY quality_score, conversation_id LIMIT $1",
    )
    .bind(limit)
    .fetch_all(pool)
    .await
}

/// Score up to 200 conversations that have no score yet, and say how many.
///
/// Every conversation starts at 0.5. A user message that corrects the
/// assistant takes 0.15 off; so do, in proportion, one that looks like a
/// prompt injection (above 0.5) and a low average sentiment (below 0.4).
pub async fn score_conversations(pool: &PgPool) -> Result<u64, sqlx::Error> {
    let scored = sqlx::query(
        "INSERT INTO training.conversation_quality (conversation_id, quality_score, signal_source)
         SELECT c.id, GREATEST(0, LEAST(1, 0.5 - COALESCE(m.penalty, 0) - COALESCE(s.penalty, 0))),
                'auto'
         FROM (
           SELECT id FROM chat.conversations c
           WHERE NOT EXISTS (
             SELECT 1 FROM training.conversation_quality q WHERE q.conversation_id = c.id
           )
           ORDER BY created_at, id LIMIT 200
         ) c
         LEFT JOIN LATERAL (
           SELECT SUM(
             CASE WHEN content ~* $1 THEN 0.15 ELSE 0 END
             + 0.1 * GREATEST(COALESCE(injection_score, 0) - 0.5, 0)
           ) AS penalty
           FROM chat.messages WHERE conversation_id = c.id AND role = 'user'
         ) m ON true
         LEFT JOIN LATERAL (
           SELECT 0.1 * GREATEST(0.4 - AVG(score), 0) AS penalty
           FROM analytics.turn_sentiments WHERE conversation_id = c.id
         ) s ON true
         ON CONFLICT (conversation_id) DO NOTHING",
    )
    .bind("that's wrong|try again|no,|incorrect|that's not|wrong answer")
    .execute(pool)
    .await?;
    Ok(scored.rows_affected())
}

// ── Computer-use episodes ───────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct EpisodeRow {
    pub id: String,
    pub session_id: String,
    pub skill_name: String,
    pub state_encoding: Value,
    pub action_type: String,
    pub action_target: String,
    pub action_value: String,
    pub reward: f32,
    pub done: bool,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NewEpisode {
    pub session_id: String,
    pub skill_name: String,
    pub state_encoding: serde_json::Map<String, Value>,
    pub action_type: String,
    pub action_target: String,
    pub action_value: String,
    pub reward: f32,
    pub done: bool,
}

pub async fn create_episode(
    pool: &PgPool,
    id: &str,
    new: &NewEpisode,
) -> Result<EpisodeRow, sqlx::Error> {
    sqlx::query_as::<_, EpisodeRow>(
        "INSERT INTO training.computer_use_episodes
           (id, session_id, skill_name, state_encoding, action_type, action_target,
            action_value, reward, done)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *",
    )
    .bind(id)
    .bind(&new.session_id)
    .bind(&new.skill_name)
    .bind(Json(&new.state_encoding))
    .bind(&new.action_type)
    .bind(&new.action_target)
    .bind(&new.action_value)
    .bind(new.reward)
    .bind(new.done)
    .fetch_one(pool)
    .await
}

pub async fn list_episodes(
    pool: &PgPool,
    skill_name: Option<&str>,
    session_id: Option<&str>,
    limit: i64,
) -> Result<Vec<EpisodeRow>, sqlx::Error> {
    sqlx::query_as::<_, EpisodeRow>(
        "SELECT * FROM training.computer_use_episodes
         WHERE ($1::text IS NULL OR skill_name = $1) AND ($2::text IS NULL OR session_id = $2)
         ORDER BY created_at DESC, id LIMIT $3",
    )
    .bind(skill_name)
    .bind(session_id)
    .bind(limit)
    .fetch_all(pool)
    .await
}

/// The episodes that come after `after` (created at, id), oldest first.
pub async fn export_episodes(
    pool: &PgPool,
    after: &(DateTime<Utc>, String),
    limit: i64,
) -> Result<Vec<EpisodeRow>, sqlx::Error> {
    sqlx::query_as::<_, EpisodeRow>(
        "SELECT * FROM training.computer_use_episodes WHERE (created_at, id) > ($1, $2)
         ORDER BY created_at, id LIMIT $3",
    )
    .bind(after.0)
    .bind(&after.1)
    .bind(limit)
    .fetch_all(pool)
    .await
}

pub async fn delete_episode(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let delete = sqlx::query("DELETE FROM training.computer_use_episodes WHERE id = $1").bind(id);
    changed(pool, delete).await
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct SkillStats {
    pub skill_name: String,
    pub episode_count: i64,
    /// The share of episodes that ended their task.
    pub success_rate: f64,
    pub avg_reward: f64,
}

/// Per skill, the most recorded first.
pub async fn episode_stats(pool: &PgPool) -> Result<Vec<SkillStats>, sqlx::Error> {
    sqlx::query_as::<_, SkillStats>(
        "SELECT skill_name, COUNT(*) AS episode_count,
                AVG(done::int)::float8 AS success_rate, AVG(reward) AS avg_reward
         FROM training.computer_use_episodes GROUP BY skill_name
         ORDER BY COUNT(*) DESC, skill_name",
    )
    .fetch_all(pool)
    .await
}

// ── Pipeline approvals and lineage ──────────────────────────────────────

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalRow {
    pub id: String,
    pub workflow_run_id: String,
    pub step_id: String,
    pub status: String,
    pub report: Option<Value>,
    pub timeout_ms: i64,
    pub decided_by: Option<String>,
    pub decision_reason: Option<String>,
    #[serde(serialize_with = "ts_milliseconds::serialize")]
    pub created_at: DateTime<Utc>,
    #[serde(serialize_with = "ts_milliseconds_option::serialize")]
    pub decided_at: Option<DateTime<Utc>>,
    #[serde(serialize_with = "ts_milliseconds::serialize")]
    pub expires_at: DateTime<Utc>,
}

pub async fn list_approvals(
    pool: &PgPool,
    status: Option<&str>,
    workflow_run_id: Option<&str>,
) -> Result<Vec<ApprovalRow>, sqlx::Error> {
    sqlx::query_as::<_, ApprovalRow>(
        "SELECT * FROM training.approval_requests
         WHERE ($1::text IS NULL OR status = $1) AND ($2::text IS NULL OR workflow_run_id = $2)
         ORDER BY created_at DESC, id LIMIT 200",
    )
    .bind(status)
    .bind(workflow_run_id)
    .fetch_all(pool)
    .await
}

pub async fn get_approval(pool: &PgPool, id: &str) -> Result<Option<ApprovalRow>, sqlx::Error> {
    sqlx::query_as::<_, ApprovalRow>("SELECT * FROM training.approval_requests WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

/// `false` if there is no such request, or it is already decided.
pub async fn decide_approval(
    pool: &PgPool,
    id: &str,
    status: &str,
    decided_by: Option<&str>,
    reason: Option<&str>,
) -> Result<bool, sqlx::Error> {
    let decide = sqlx::query(
        "UPDATE training.approval_requests
         SET status = $2, decided_by = $3, decision_reason = $4, decided_at = now()
         WHERE id = $1 AND status = 'pending'",
    )
    .bind(id)
    .bind(status)
    .bind(decided_by)
    .bind(reason);
    changed(pool, decide).await
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct LineageRow {
    pub id: String,
    pub workflow_run_id: String,
    pub workflow_id: String,
    pub dataset_id: Option<String>,
    pub dataset_path: Option<String>,
    pub dataset_sample_count: Option<i32>,
    pub dataset_filters: Option<Value>,
    pub dataset_snapshotted_at: Option<DateTime<Utc>>,
    pub training_job_id: Option<String>,
    pub training_job_type: Option<String>,
    pub training_job_status: Option<String>,
    pub eval_id: Option<String>,
    pub eval_metrics: Option<Value>,
    pub eval_completed_at: Option<DateTime<Utc>>,
    pub deployed_model_version: Option<String>,
    pub deployed_personality_id: Option<String>,
    pub deployed_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

pub async fn list_lineage(pool: &PgPool) -> Result<Vec<LineageRow>, sqlx::Error> {
    sqlx::query_as::<_, LineageRow>(
        "SELECT * FROM training.pipeline_lineage ORDER BY created_at DESC, id LIMIT 50",
    )
    .fetch_all(pool)
    .await
}

pub async fn get_lineage_by_run(
    pool: &PgPool,
    workflow_run_id: &str,
) -> Result<Option<LineageRow>, sqlx::Error> {
    sqlx::query_as::<_, LineageRow>(
        "SELECT * FROM training.pipeline_lineage WHERE workflow_run_id = $1
         ORDER BY created_at DESC LIMIT 1",
    )
    .bind(workflow_run_id)
    .fetch_optional(pool)
    .await
}

// ── Pre-training jobs ───────────────────────────────────────────────────

pub const PRETRAIN_STATUSES: [&str; 7] = [
    "pending",
    "validating",
    "tokenizing",
    "training",
    "complete",
    "failed",
    "cancelled",
];

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct PretrainJobRow {
    pub id: String,
    pub name: String,
    pub status: String,
    pub architecture: String,
    pub parameter_count: String,
    pub vocab_size: i32,
    pub context_length: i32,
    pub hidden_size: i32,
    pub num_layers: i32,
    pub num_heads: i32,
    pub intermediate_size: i32,
    pub corpus_source_ids: Value,
    pub total_tokens: i64,
    pub tokens_processed: i64,
    pub batch_size: i32,
    pub gradient_accumulation_steps: i32,
    pub learning_rate: f64,
    pub lr_schedule: String,
    pub warmup_steps: i32,
    pub weight_decay: f64,
    pub max_steps: i32,
    pub current_step: i32,
    pub checkpoint_steps: i32,
    pub eval_steps: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub training_loss: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub validation_loss: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub validation_perplexity: Option<f64>,
    pub image: String,
    pub container_id: Option<String>,
    pub output_path: Option<String>,
    pub error_message: Option<String>,
    pub num_gpus: i32,
    /// Unix ms; the next two are 0 until they happen.
    pub created_at: i64,
    pub started_at: i64,
    pub completed_at: i64,
    pub tenant_id: String,
    pub backend: String,
    pub ifran_delegated_job_id: Option<String>,
}

pub async fn list_pretrain_jobs(
    pool: &PgPool,
    tenant_id: &str,
    status: Option<&str>,
) -> Result<Vec<PretrainJobRow>, sqlx::Error> {
    sqlx::query_as::<_, PretrainJobRow>(
        "SELECT * FROM training.pretrain_jobs
         WHERE tenant_id = $1 AND ($2::text IS NULL OR status = $2)
         ORDER BY created_at DESC, id LIMIT 100",
    )
    .bind(tenant_id)
    .bind(status)
    .fetch_all(pool)
    .await
}

pub async fn get_pretrain_job(
    pool: &PgPool,
    tenant_id: &str,
    id: &str,
) -> Result<Option<PretrainJobRow>, sqlx::Error> {
    sqlx::query_as::<_, PretrainJobRow>(
        "SELECT * FROM training.pretrain_jobs WHERE id = $1 AND tenant_id = $2",
    )
    .bind(id)
    .bind(tenant_id)
    .fetch_optional(pool)
    .await
}

/// `false` if there is no such job, or it is over.
pub async fn cancel_pretrain_job(
    pool: &PgPool,
    tenant_id: &str,
    id: &str,
) -> Result<bool, sqlx::Error> {
    let cancel = sqlx::query(
        "UPDATE training.pretrain_jobs SET status = 'cancelled', completed_at = $3
         WHERE id = $1 AND tenant_id = $2
           AND status IN ('pending', 'validating', 'tokenizing', 'training')",
    )
    .bind(id)
    .bind(tenant_id)
    .bind(Utc::now().timestamp_millis());
    changed(pool, cancel).await
}

pub async fn delete_pretrain_job(
    pool: &PgPool,
    tenant_id: &str,
    id: &str,
) -> Result<bool, sqlx::Error> {
    let delete = sqlx::query("DELETE FROM training.pretrain_jobs WHERE id = $1 AND tenant_id = $2")
        .bind(id)
        .bind(tenant_id);
    changed(pool, delete).await
}

/// What a training container reports; an absent field stays as it is.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PretrainProgress {
    pub current_step: Option<i32>,
    pub tokens_processed: Option<i64>,
    pub training_loss: Option<f64>,
    pub validation_loss: Option<f64>,
    pub validation_perplexity: Option<f64>,
    pub status: Option<String>,
}

pub async fn update_pretrain_progress(
    pool: &PgPool,
    tenant_id: &str,
    id: &str,
    progress: &PretrainProgress,
) -> Result<Option<PretrainJobRow>, sqlx::Error> {
    sqlx::query_as::<_, PretrainJobRow>(
        "UPDATE training.pretrain_jobs
         SET current_step = COALESCE($3, current_step),
             tokens_processed = COALESCE($4, tokens_processed),
             training_loss = COALESCE($5, training_loss),
             validation_loss = COALESCE($6, validation_loss),
             validation_perplexity = COALESCE($7, validation_perplexity),
             status = COALESCE($8, status)
         WHERE id = $1 AND tenant_id = $2 RETURNING *",
    )
    .bind(id)
    .bind(tenant_id)
    .bind(progress.current_step)
    .bind(progress.tokens_processed)
    .bind(progress.training_loss)
    .bind(progress.validation_loss)
    .bind(progress.validation_perplexity)
    .bind(&progress.status)
    .fetch_optional(pool)
    .await
}

// ── Continual learning ──────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct RefreshJobRow {
    pub id: Uuid,
    pub name: String,
    pub target_dataset_id: Option<Uuid>,
    pub curation_rules: Value,
    pub last_conversation_ts: Option<DateTime<Utc>>,
    pub samples_added: Option<i32>,
    pub schedule_cron: Option<String>,
    pub status: Option<String>,
    pub last_run_at: Option<DateTime<Utc>>,
    pub next_run_at: Option<DateTime<Utc>>,
    pub created_at: Option<DateTime<Utc>>,
}

pub async fn list_refresh_jobs(pool: &PgPool) -> Result<Vec<RefreshJobRow>, sqlx::Error> {
    sqlx::query_as::<_, RefreshJobRow>(
        "SELECT * FROM training.dataset_refresh_jobs ORDER BY created_at DESC, id LIMIT 100",
    )
    .fetch_all(pool)
    .await
}

pub async fn delete_refresh_job(pool: &PgPool, id: Uuid) -> Result<bool, sqlx::Error> {
    let delete = sqlx::query("DELETE FROM training.dataset_refresh_jobs WHERE id = $1").bind(id);
    changed(pool, delete).await
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct DriftBaselineRow {
    pub id: Uuid,
    pub personality_id: Uuid,
    pub baseline_mean: f64,
    pub baseline_stddev: f64,
    pub sample_count: i32,
    pub threshold: Option<f64>,
    pub computed_at: Option<DateTime<Utc>>,
}

/// Take the scores of the personality's conversations as its normal quality.
/// `None`, storing nothing, if none is scored.
pub async fn create_drift_baseline(
    pool: &PgPool,
    personality_id: Uuid,
    threshold: f64,
) -> Result<Option<DriftBaselineRow>, sqlx::Error> {
    sqlx::query_as::<_, DriftBaselineRow>(
        "INSERT INTO training.drift_baselines
           (personality_id, baseline_mean, baseline_stddev, sample_count, threshold)
         SELECT $1::uuid, AVG(q.quality_score), COALESCE(STDDEV(q.quality_score), 0), COUNT(*), $2
         FROM training.conversation_quality q
         JOIN chat.conversations c ON c.id = q.conversation_id
         WHERE c.personality_id = $1::uuid::text
         HAVING COUNT(*) > 0
         RETURNING *",
    )
    .bind(personality_id)
    .bind(threshold)
    .fetch_optional(pool)
    .await
}

pub async fn list_drift_baselines(pool: &PgPool) -> Result<Vec<DriftBaselineRow>, sqlx::Error> {
    sqlx::query_as::<_, DriftBaselineRow>(
        "SELECT * FROM training.drift_baselines ORDER BY computed_at DESC, id LIMIT 100",
    )
    .fetch_all(pool)
    .await
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct DriftSnapshotRow {
    pub id: Uuid,
    pub baseline_id: Uuid,
    pub current_mean: f64,
    pub current_stddev: f64,
    pub sample_count: i32,
    pub drift_magnitude: f64,
    pub alert_triggered: Option<bool>,
    pub computed_at: Option<DateTime<Utc>>,
}

pub async fn list_drift_snapshots(
    pool: &PgPool,
    baseline_id: Uuid,
) -> Result<Vec<DriftSnapshotRow>, sqlx::Error> {
    sqlx::query_as::<_, DriftSnapshotRow>(
        "SELECT * FROM training.drift_snapshots WHERE baseline_id = $1
         ORDER BY computed_at DESC, id LIMIT 100",
    )
    .bind(baseline_id)
    .fetch_all(pool)
    .await
}

/// Compare every baseline with the conversations scored since, once there are
/// five. The magnitude counts standard deviations, or is the plain difference
/// where the baseline had no spread.
pub async fn check_drift(pool: &PgPool) -> Result<Vec<DriftSnapshotRow>, sqlx::Error> {
    sqlx::query_as::<_, DriftSnapshotRow>(
        "INSERT INTO training.drift_snapshots
           (baseline_id, current_mean, current_stddev, sample_count, drift_magnitude,
            alert_triggered)
         SELECT b.id, now.mean, now.stddev, now.total, m.magnitude,
                m.magnitude > COALESCE(b.threshold, 0.15)
         FROM training.drift_baselines b
         CROSS JOIN LATERAL (
           SELECT AVG(q.quality_score) AS mean, COALESCE(STDDEV(q.quality_score), 0) AS stddev,
                  COUNT(*) AS total
           FROM training.conversation_quality q
           JOIN chat.conversations c ON c.id = q.conversation_id
           WHERE c.personality_id = b.personality_id::text AND q.scored_at > b.computed_at
         ) now
         CROSS JOIN LATERAL (
           SELECT ABS(now.mean - b.baseline_mean)
                  / CASE WHEN b.baseline_stddev > 0 THEN b.baseline_stddev ELSE 1 END AS magnitude
         ) m
         WHERE now.total >= 5
         RETURNING *",
    )
    .fetch_all(pool)
    .await
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct OnlineUpdateRow {
    pub id: Uuid,
    pub personality_id: Uuid,
    pub adapter_name: String,
    pub conversation_ids: Vec<String>,
    pub gradient_accumulation_steps: Option<i32>,
    pub replay_buffer_size: Option<i32>,
    pub status: Option<String>,
    pub container_id: Option<String>,
    pub error_message: Option<String>,
    pub created_at: Option<DateTime<Utc>>,
    pub completed_at: Option<DateTime<Utc>>,
}

pub async fn list_online_updates(pool: &PgPool) -> Result<Vec<OnlineUpdateRow>, sqlx::Error> {
    sqlx::query_as::<_, OnlineUpdateRow>(
        "SELECT * FROM training.online_update_jobs ORDER BY created_at DESC, id LIMIT 100",
    )
    .fetch_all(pool)
    .await
}

pub async fn get_online_update(
    pool: &PgPool,
    id: Uuid,
) -> Result<Option<OnlineUpdateRow>, sqlx::Error> {
    sqlx::query_as::<_, OnlineUpdateRow>("SELECT * FROM training.online_update_jobs WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}
