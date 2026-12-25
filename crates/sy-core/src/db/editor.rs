//! Editor storage — `editor.annotations`, passages of code marked as training
//! data.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sqlx::PgPool;

/// An annotation as the TS `Annotation`.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct AnnotationRow {
    pub id: String,
    pub file_path: String,
    pub start_line: i32,
    pub end_line: i32,
    pub selected_text: String,
    /// `good`, `bad`, `instruction` or `response`.
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub personality_id: Option<String>,
    #[serde(skip)]
    pub created_by: Option<String>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewAnnotation {
    pub file_path: String,
    pub start_line: i32,
    pub end_line: i32,
    pub selected_text: String,
    pub label: String,
    pub note: Option<String>,
    pub personality_id: Option<String>,
}

/// Newest first.
pub async fn list_annotations(
    pool: &PgPool,
    file_path: Option<&str>,
    personality_id: Option<&str>,
    limit: i64,
) -> Result<Vec<AnnotationRow>, sqlx::Error> {
    sqlx::query_as::<_, AnnotationRow>(
        "SELECT * FROM editor.annotations
         WHERE ($1::text IS NULL OR file_path = $1) AND ($2::text IS NULL OR personality_id = $2)
         ORDER BY created_at DESC, id DESC LIMIT $3",
    )
    .bind(file_path)
    .bind(personality_id)
    .bind(limit)
    .fetch_all(pool)
    .await
}

pub async fn create_annotation(
    pool: &PgPool,
    annotation: &NewAnnotation,
    created_by: Option<&str>,
) -> Result<AnnotationRow, sqlx::Error> {
    sqlx::query_as::<_, AnnotationRow>(
        "INSERT INTO editor.annotations
           (id, file_path, start_line, end_line, selected_text, label, note, personality_id, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *",
    )
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(&annotation.file_path)
    .bind(annotation.start_line)
    .bind(annotation.end_line)
    .bind(&annotation.selected_text)
    .bind(&annotation.label)
    .bind(&annotation.note)
    .bind(&annotation.personality_id)
    .bind(created_by)
    .fetch_one(pool)
    .await
}

pub async fn delete_annotation(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM editor.annotations WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}
