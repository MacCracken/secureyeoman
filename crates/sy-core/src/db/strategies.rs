//! Reasoning strategy storage — `soul.reasoning_strategies`. The built-in
//! ones are seeded by `004_sy_core.sql`.

use serde::{Deserialize, Serialize};
use sqlx::PgPool;

/// A row of `soul.reasoning_strategies`, in the wire shape of the TS
/// `ReasoningStrategy`.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct StrategyRow {
    pub id: String,
    pub name: String,
    pub slug: String,
    pub description: String,
    pub prompt_prefix: String,
    pub category: String,
    pub is_builtin: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Body of a strategy create or update; on update absent fields keep their
/// value.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StrategyInput {
    pub name: Option<String>,
    pub slug: Option<String>,
    pub description: Option<String>,
    pub prompt_prefix: Option<String>,
    pub category: Option<String>,
}

const CATEGORIES: &[&str] = &[
    "chain_of_thought",
    "tree_of_thought",
    "reflexion",
    "self_refine",
    "self_consistent",
    "chain_of_density",
    "argument_of_thought",
    "standard",
];

impl StrategyInput {
    /// Validate against the TS `ReasoningStrategySchema`. `creating` requires
    /// everything but the description.
    pub fn validate(&self, creating: bool) -> Result<(), String> {
        for (field, value, min, max) in [
            ("name", &self.name, 1, 200),
            ("slug", &self.slug, 1, 100),
            ("description", &self.description, 0, 2000),
            ("promptPrefix", &self.prompt_prefix, 0, 4000),
            ("category", &self.category, 1, 100),
        ] {
            match value {
                None if creating && field != "description" => {
                    return Err(format!("{field} is required"));
                }
                Some(v) if !(min..=max).contains(&v.trim().chars().count()) => {
                    return Err(format!("{field} must have {min} to {max} characters"));
                }
                _ => {}
            }
        }
        if self.slug.as_ref().is_some_and(|s| {
            !s.chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        }) {
            return Err("slug may only use lowercase letters, digits and hyphens".into());
        }
        if self
            .category
            .as_deref()
            .is_some_and(|c| !CATEGORIES.contains(&c))
        {
            return Err(format!(
                "category must be one of: {}",
                CATEGORIES.join(", ")
            ));
        }
        Ok(())
    }
}

/// Strategies, the built-in ones first, and the total match count.
pub async fn list_strategies(
    pool: &PgPool,
    category: Option<&str>,
    limit: i64,
    offset: i64,
) -> Result<(Vec<StrategyRow>, i64), sqlx::Error> {
    let total = sqlx::query_scalar(
        "SELECT COUNT(*) FROM soul.reasoning_strategies WHERE ($1::text IS NULL OR category = $1)",
    )
    .bind(category)
    .fetch_one(pool)
    .await?;
    let rows = sqlx::query_as(
        "SELECT * FROM soul.reasoning_strategies
         WHERE ($1::text IS NULL OR category = $1)
         ORDER BY is_builtin DESC, name ASC, id ASC
         LIMIT $2 OFFSET $3",
    )
    .bind(category)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

pub async fn get_strategy(pool: &PgPool, id: &str) -> Result<Option<StrategyRow>, sqlx::Error> {
    sqlx::query_as("SELECT * FROM soul.reasoning_strategies WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

pub async fn get_strategy_by_slug(
    pool: &PgPool,
    slug: &str,
) -> Result<Option<StrategyRow>, sqlx::Error> {
    sqlx::query_as("SELECT * FROM soul.reasoning_strategies WHERE slug = $1")
        .bind(slug)
        .fetch_optional(pool)
        .await
}

/// Create a custom strategy; `input` must already be validated with
/// `creating = true`. A slug in use is a unique violation.
pub async fn create_strategy(
    pool: &PgPool,
    id: &str,
    input: &StrategyInput,
) -> Result<StrategyRow, sqlx::Error> {
    sqlx::query_as(
        "INSERT INTO soul.reasoning_strategies
             (id, name, slug, description, prompt_prefix, category, is_builtin, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, false, $7, $7)
         RETURNING *",
    )
    .bind(id)
    .bind(input.name.as_deref().map(str::trim).unwrap_or_default())
    .bind(input.slug.as_deref().unwrap_or_default())
    .bind(input.description.as_deref().unwrap_or_default())
    .bind(input.prompt_prefix.as_deref().unwrap_or_default())
    .bind(input.category.as_deref().unwrap_or_default())
    .bind(now_ms())
    .fetch_one(pool)
    .await
}

/// Update a custom strategy. `None` if there is none with this id: a built-in
/// one is never changed.
pub async fn update_strategy(
    pool: &PgPool,
    id: &str,
    input: &StrategyInput,
) -> Result<Option<StrategyRow>, sqlx::Error> {
    sqlx::query_as(
        "UPDATE soul.reasoning_strategies SET
             name = COALESCE($2, name),
             slug = COALESCE($3, slug),
             description = COALESCE($4, description),
             prompt_prefix = COALESCE($5, prompt_prefix),
             category = COALESCE($6, category),
             updated_at = $7
         WHERE id = $1 AND NOT is_builtin
         RETURNING *",
    )
    .bind(id)
    .bind(input.name.as_deref().map(str::trim))
    .bind(input.slug.as_deref())
    .bind(input.description.as_deref())
    .bind(input.prompt_prefix.as_deref())
    .bind(input.category.as_deref())
    .bind(now_ms())
    .fetch_optional(pool)
    .await
}

/// Delete a custom strategy. `false` if there is none with this id: a
/// built-in one is never deleted.
pub async fn delete_strategy(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result =
        sqlx::query("DELETE FROM soul.reasoning_strategies WHERE id = $1 AND NOT is_builtin")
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

#[cfg(test)]
mod tests {
    use super::*;

    fn input(json: &str) -> StrategyInput {
        serde_json::from_str(json).unwrap()
    }

    #[test]
    fn validation_follows_the_ts_schema() {
        let full = r#"{"name":"N","slug":"n-1","promptPrefix":"","category":"standard"}"#;
        assert!(input(full).validate(true).is_ok());
        assert!(input(r#"{"name":"N"}"#).validate(true).is_err());
        assert!(input(r#"{"name":"N"}"#).validate(false).is_ok());
        for invalid in [
            r#"{"name":" "}"#,
            r#"{"slug":"Not A Slug"}"#,
            r#"{"category":"telepathy"}"#,
        ] {
            assert!(input(invalid).validate(false).is_err(), "{invalid}");
        }
        let long = format!(r#"{{"promptPrefix":"{}"}}"#, "x".repeat(4001));
        assert!(input(&long).validate(false).is_err());
    }
}
