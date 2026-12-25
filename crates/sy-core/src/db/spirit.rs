//! Spirit storage — passions, inspirations, pains via PostgreSQL.

use serde::{Deserialize, Serialize};
use sqlx::PgPool;

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct PassionRow {
    pub id: String,
    pub name: String,
    pub description: String,
    pub intensity: f64,
    pub is_active: bool,
    pub created_at: i64,
    pub updated_at: i64,
    pub personality_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct InspirationRow {
    pub id: String,
    pub source: String,
    pub description: String,
    pub impact: f64,
    pub is_active: bool,
    pub created_at: i64,
    pub updated_at: i64,
    pub personality_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct PainRow {
    pub id: String,
    /// The API calls the column `trigger`, a reserved word in SQL.
    #[serde(rename = "trigger")]
    pub trigger_name: String,
    pub description: String,
    pub severity: f64,
    pub is_active: bool,
    pub created_at: i64,
    pub updated_at: i64,
    pub personality_id: Option<String>,
}

/// How many entries each of the three lists may hold (the TS `SpiritConfig`
/// defaults).
pub const MAX_ENTRIES: i64 = 20;

/// Body of a passion create or update; on update absent fields keep their
/// value.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PassionInput {
    pub name: Option<String>,
    pub description: Option<String>,
    pub intensity: Option<f64>,
    pub is_active: Option<bool>,
}

/// Body of an inspiration create or update.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InspirationInput {
    pub source: Option<String>,
    pub description: Option<String>,
    pub impact: Option<f64>,
    pub is_active: Option<bool>,
}

/// Body of a pain create or update.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PainInput {
    pub trigger: Option<String>,
    pub description: Option<String>,
    pub severity: Option<f64>,
    pub is_active: Option<bool>,
}

/// The TS schema limits the three share: a title (required to create), a
/// description and a level from 0 to 1.
fn check(
    creating: bool,
    title: (&str, Option<&str>),
    description: Option<&str>,
    level: (&str, Option<f64>),
) -> Result<(), String> {
    let (field, value) = title;
    match value.map(|v| v.trim().chars().count()) {
        None if creating => return Err(format!("{field} is required")),
        Some(n) if !(1..=200).contains(&n) => {
            return Err(format!("{field} must have 1 to 200 characters"));
        }
        _ => {}
    }
    if description.is_some_and(|d| d.chars().count() > 2000) {
        return Err("description must be at most 2000 characters".into());
    }
    let (field, value) = level;
    if value.is_some_and(|v| !(0.0..=1.0).contains(&v)) {
        return Err(format!("{field} must be from 0 to 1"));
    }
    Ok(())
}

impl PassionInput {
    pub fn validate(&self, creating: bool) -> Result<(), String> {
        check(
            creating,
            ("name", self.name.as_deref()),
            self.description.as_deref(),
            ("intensity", self.intensity),
        )
    }
}

impl InspirationInput {
    pub fn validate(&self, creating: bool) -> Result<(), String> {
        check(
            creating,
            ("source", self.source.as_deref()),
            self.description.as_deref(),
            ("impact", self.impact),
        )
    }
}

impl PainInput {
    pub fn validate(&self, creating: bool) -> Result<(), String> {
        check(
            creating,
            ("trigger", self.trigger.as_deref()),
            self.description.as_deref(),
            ("severity", self.severity),
        )
    }
}

pub async fn get_passion(pool: &PgPool, id: &str) -> Result<Option<PassionRow>, sqlx::Error> {
    sqlx::query_as::<_, PassionRow>("SELECT * FROM spirit.passions WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

pub async fn get_inspiration(
    pool: &PgPool,
    id: &str,
) -> Result<Option<InspirationRow>, sqlx::Error> {
    sqlx::query_as::<_, InspirationRow>("SELECT * FROM spirit.inspirations WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

pub async fn get_pain(pool: &PgPool, id: &str) -> Result<Option<PainRow>, sqlx::Error> {
    sqlx::query_as::<_, PainRow>("SELECT * FROM spirit.pains WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

pub async fn list_passions(
    pool: &PgPool,
    personality_id: Option<&str>,
) -> Result<Vec<PassionRow>, sqlx::Error> {
    if let Some(pid) = personality_id {
        sqlx::query_as::<_, PassionRow>(
            "SELECT * FROM spirit.passions WHERE personality_id = $1 ORDER BY intensity DESC",
        )
        .bind(pid)
        .fetch_all(pool)
        .await
    } else {
        sqlx::query_as::<_, PassionRow>("SELECT * FROM spirit.passions ORDER BY intensity DESC")
            .fetch_all(pool)
            .await
    }
}

pub async fn list_inspirations(
    pool: &PgPool,
    personality_id: Option<&str>,
) -> Result<Vec<InspirationRow>, sqlx::Error> {
    if let Some(pid) = personality_id {
        sqlx::query_as::<_, InspirationRow>(
            "SELECT * FROM spirit.inspirations WHERE personality_id = $1 ORDER BY impact DESC",
        )
        .bind(pid)
        .fetch_all(pool)
        .await
    } else {
        sqlx::query_as::<_, InspirationRow>(
            "SELECT * FROM spirit.inspirations ORDER BY impact DESC",
        )
        .fetch_all(pool)
        .await
    }
}

pub async fn list_pains(
    pool: &PgPool,
    personality_id: Option<&str>,
) -> Result<Vec<PainRow>, sqlx::Error> {
    if let Some(pid) = personality_id {
        sqlx::query_as::<_, PainRow>(
            "SELECT * FROM spirit.pains WHERE personality_id = $1 ORDER BY severity DESC",
        )
        .bind(pid)
        .fetch_all(pool)
        .await
    } else {
        sqlx::query_as::<_, PainRow>("SELECT * FROM spirit.pains ORDER BY severity DESC")
            .fetch_all(pool)
            .await
    }
}

/// Create a passion; `input` must already be validated with `creating = true`.
/// `None` when the list is full ([`MAX_ENTRIES`]).
pub async fn create_passion(
    pool: &PgPool,
    id: &str,
    input: &PassionInput,
) -> Result<Option<PassionRow>, sqlx::Error> {
    sqlx::query_as::<_, PassionRow>(
        "INSERT INTO spirit.passions (id, name, description, intensity, is_active, created_at, updated_at)
         SELECT $1, $2, $3, $4, $5, $6, $6
         WHERE (SELECT COUNT(*) FROM spirit.passions) < $7
         RETURNING *",
    )
    .bind(id)
    .bind(input.name.as_deref().map(str::trim).unwrap_or_default())
    .bind(input.description.as_deref().unwrap_or_default())
    .bind(input.intensity.unwrap_or(0.5))
    .bind(input.is_active.unwrap_or(true))
    .bind(now_ms())
    .bind(MAX_ENTRIES)
    .fetch_optional(pool)
    .await
}

/// Update a passion; `None` if it does not exist.
pub async fn update_passion(
    pool: &PgPool,
    id: &str,
    input: &PassionInput,
) -> Result<Option<PassionRow>, sqlx::Error> {
    sqlx::query_as::<_, PassionRow>(
        "UPDATE spirit.passions SET
             name = COALESCE($2, name),
             description = COALESCE($3, description),
             intensity = COALESCE($4, intensity),
             is_active = COALESCE($5, is_active),
             updated_at = $6
         WHERE id = $1
         RETURNING *",
    )
    .bind(id)
    .bind(input.name.as_deref().map(str::trim))
    .bind(input.description.as_deref())
    .bind(input.intensity)
    .bind(input.is_active)
    .bind(now_ms())
    .fetch_optional(pool)
    .await
}

/// Delete a passion; `false` if it does not exist.
pub async fn delete_passion(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM spirit.passions WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}

/// Create an inspiration; `input` must already be validated with `creating = true`.
/// `None` when the list is full ([`MAX_ENTRIES`]).
pub async fn create_inspiration(
    pool: &PgPool,
    id: &str,
    input: &InspirationInput,
) -> Result<Option<InspirationRow>, sqlx::Error> {
    sqlx::query_as::<_, InspirationRow>(
        "INSERT INTO spirit.inspirations (id, source, description, impact, is_active, created_at, updated_at)
         SELECT $1, $2, $3, $4, $5, $6, $6
         WHERE (SELECT COUNT(*) FROM spirit.inspirations) < $7
         RETURNING *",
    )
    .bind(id)
    .bind(input.source.as_deref().map(str::trim).unwrap_or_default())
    .bind(input.description.as_deref().unwrap_or_default())
    .bind(input.impact.unwrap_or(0.5))
    .bind(input.is_active.unwrap_or(true))
    .bind(now_ms())
    .bind(MAX_ENTRIES)
    .fetch_optional(pool)
    .await
}

/// Update an inspiration; `None` if it does not exist.
pub async fn update_inspiration(
    pool: &PgPool,
    id: &str,
    input: &InspirationInput,
) -> Result<Option<InspirationRow>, sqlx::Error> {
    sqlx::query_as::<_, InspirationRow>(
        "UPDATE spirit.inspirations SET
             source = COALESCE($2, source),
             description = COALESCE($3, description),
             impact = COALESCE($4, impact),
             is_active = COALESCE($5, is_active),
             updated_at = $6
         WHERE id = $1
         RETURNING *",
    )
    .bind(id)
    .bind(input.source.as_deref().map(str::trim))
    .bind(input.description.as_deref())
    .bind(input.impact)
    .bind(input.is_active)
    .bind(now_ms())
    .fetch_optional(pool)
    .await
}

/// Delete an inspiration; `false` if it does not exist.
pub async fn delete_inspiration(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM spirit.inspirations WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}

/// Create a pain; `input` must already be validated with `creating = true`.
/// `None` when the list is full ([`MAX_ENTRIES`]).
pub async fn create_pain(
    pool: &PgPool,
    id: &str,
    input: &PainInput,
) -> Result<Option<PainRow>, sqlx::Error> {
    sqlx::query_as::<_, PainRow>(
        "INSERT INTO spirit.pains (id, trigger_name, description, severity, is_active, created_at, updated_at)
         SELECT $1, $2, $3, $4, $5, $6, $6
         WHERE (SELECT COUNT(*) FROM spirit.pains) < $7
         RETURNING *",
    )
    .bind(id)
    .bind(input.trigger.as_deref().map(str::trim).unwrap_or_default())
    .bind(input.description.as_deref().unwrap_or_default())
    .bind(input.severity.unwrap_or(0.5))
    .bind(input.is_active.unwrap_or(true))
    .bind(now_ms())
    .bind(MAX_ENTRIES)
    .fetch_optional(pool)
    .await
}

/// Update a pain; `None` if it does not exist.
pub async fn update_pain(
    pool: &PgPool,
    id: &str,
    input: &PainInput,
) -> Result<Option<PainRow>, sqlx::Error> {
    sqlx::query_as::<_, PainRow>(
        "UPDATE spirit.pains SET
             trigger_name = COALESCE($2, trigger_name),
             description = COALESCE($3, description),
             severity = COALESCE($4, severity),
             is_active = COALESCE($5, is_active),
             updated_at = $6
         WHERE id = $1
         RETURNING *",
    )
    .bind(id)
    .bind(input.trigger.as_deref().map(str::trim))
    .bind(input.description.as_deref())
    .bind(input.severity)
    .bind(input.is_active)
    .bind(now_ms())
    .fetch_optional(pool)
    .await
}

/// Delete a pain; `false` if it does not exist.
pub async fn delete_pain(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM spirit.pains WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
