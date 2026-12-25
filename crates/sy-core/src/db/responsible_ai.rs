//! Model cards: what a personality's model is for, and its limits.

use serde::Serialize;
use sqlx::PgPool;

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ModelCardRow {
    pub id: String,
    pub personality_id: String,
    pub model_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    pub intended_use: String,
    pub limitations: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ethical_considerations: Option<String>,
    /// EU AI Act class, when somebody has set one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub risk_classification: Option<String>,
    /// Unix ms.
    pub created_at: i64,
    pub updated_at: i64,
}

pub struct NewModelCard<'a> {
    pub personality_id: &'a str,
    pub model_name: &'a str,
    pub version: Option<&'a str>,
    pub intended_use: &'a str,
    pub limitations: &'a str,
    pub ethical_considerations: Option<&'a str>,
    pub risk_classification: Option<&'a str>,
}

pub async fn create_model_card(
    pool: &PgPool,
    id: &str,
    new: &NewModelCard<'_>,
) -> Result<ModelCardRow, sqlx::Error> {
    sqlx::query_as::<_, ModelCardRow>(
        "INSERT INTO responsible_ai.model_cards
           (id, personality_id, model_name, version, intended_use, limitations,
            ethical_considerations, risk_classification, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9) RETURNING *",
    )
    .bind(id)
    .bind(new.personality_id)
    .bind(new.model_name)
    .bind(new.version)
    .bind(new.intended_use)
    .bind(new.limitations)
    .bind(new.ethical_considerations)
    .bind(new.risk_classification)
    .bind(chrono::Utc::now().timestamp_millis())
    .fetch_one(pool)
    .await
}

/// Latest first.
pub async fn list_model_cards(
    pool: &PgPool,
    personality_id: Option<&str>,
    limit: i64,
) -> Result<Vec<ModelCardRow>, sqlx::Error> {
    sqlx::query_as::<_, ModelCardRow>(
        "SELECT * FROM responsible_ai.model_cards
         WHERE ($1::text IS NULL OR personality_id = $1)
         ORDER BY updated_at DESC, id DESC LIMIT $2",
    )
    .bind(personality_id)
    .bind(limit)
    .fetch_all(pool)
    .await
}

pub async fn get_model_card(pool: &PgPool, id: &str) -> Result<Option<ModelCardRow>, sqlx::Error> {
    sqlx::query_as::<_, ModelCardRow>("SELECT * FROM responsible_ai.model_cards WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}
