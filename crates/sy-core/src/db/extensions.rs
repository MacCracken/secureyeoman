//! Extension storage — manifests, hooks and webhooks (the `extensions`
//! schema), as the TS `ExtensionStorage`.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::PgPool;
use sqlx::types::Json;

/// A registered extension.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionRow {
    pub id: String,
    pub name: String,
    pub version: String,
    pub hooks: Value,
    pub enabled: bool,
    /// Unix milliseconds, as everywhere in these shapes.
    pub created_at: i64,
}

macro_rules! extension_columns {
    () => {
        "id, name, version, hooks, enabled, (EXTRACT(EPOCH FROM created_at) * 1000)::bigint AS created_at"
    };
}

/// A hook an extension's manifest declares.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeclaredHook {
    pub point: String,
    #[serde(default = "observe")]
    pub semantics: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub priority: Option<i32>,
}

pub fn observe() -> String {
    "observe".into()
}

/// The priority of a hook that names none.
pub const DEFAULT_PRIORITY: i32 = 100;

pub async fn list_extensions(pool: &PgPool) -> Result<Vec<ExtensionRow>, sqlx::Error> {
    sqlx::query_as::<_, ExtensionRow>(concat!(
        "SELECT ",
        extension_columns!(),
        " FROM extensions.manifests ORDER BY name LIMIT 1000"
    ))
    .fetch_all(pool)
    .await
}

/// Add an extension, or replace the manifest of the one with this id, and
/// register the hooks it declares that it does not have yet.
pub async fn register_extension(
    pool: &PgPool,
    id: &str,
    name: &str,
    version: &str,
    hooks: &[DeclaredHook],
) -> Result<ExtensionRow, sqlx::Error> {
    let mut tx = pool.begin().await?;
    let row = sqlx::query_as::<_, ExtensionRow>(concat!(
        "INSERT INTO extensions.manifests (id, name, version, hooks) VALUES ($1, $2, $3, $4)
         ON CONFLICT (id) DO UPDATE
           SET name = EXCLUDED.name, version = EXCLUDED.version, hooks = EXCLUDED.hooks
         RETURNING ",
        extension_columns!()
    ))
    .bind(id)
    .bind(name)
    .bind(version)
    .bind(Json(hooks))
    .fetch_one(&mut *tx)
    .await?;
    for hook in hooks {
        sqlx::query(
            "INSERT INTO extensions.hooks (id, extension_id, hook_point, semantics, priority)
             SELECT $1, $2, $3, $4, $5 WHERE NOT EXISTS
               (SELECT 1 FROM extensions.hooks
                WHERE extension_id = $2 AND hook_point = $3 AND semantics = $4)",
        )
        .bind(uuid::Uuid::now_v7().to_string())
        .bind(id)
        .bind(&hook.point)
        .bind(&hook.semantics)
        .bind(hook.priority.unwrap_or(DEFAULT_PRIORITY))
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(row)
}

/// Remove an extension; its hooks go with it.
pub async fn delete_extension(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM extensions.manifests WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct HookRow {
    pub id: String,
    pub extension_id: String,
    pub hook_point: String,
    pub semantics: String,
    pub priority: i32,
    pub enabled: bool,
    pub created_at: i64,
}

macro_rules! hook_columns {
    () => {
        "id, extension_id, hook_point, semantics, priority, enabled,
         (EXTRACT(EPOCH FROM created_at) * 1000)::bigint AS created_at"
    };
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HookFilter {
    pub extension_id: Option<String>,
    pub hook_point: Option<String>,
}

/// Hooks in the order they would run.
pub async fn list_hooks(pool: &PgPool, filter: &HookFilter) -> Result<Vec<HookRow>, sqlx::Error> {
    sqlx::query_as::<_, HookRow>(concat!(
        "SELECT ",
        hook_columns!(),
        " FROM extensions.hooks
         WHERE ($1::text IS NULL OR extension_id = $1) AND ($2::text IS NULL OR hook_point = $2)
         ORDER BY priority, extensions.hooks.created_at"
    ))
    .bind(&filter.extension_id)
    .bind(&filter.hook_point)
    .fetch_all(pool)
    .await
}

/// Fails with a foreign key violation when there is no such extension.
pub async fn create_hook(
    pool: &PgPool,
    extension_id: &str,
    hook: &DeclaredHook,
) -> Result<HookRow, sqlx::Error> {
    sqlx::query_as::<_, HookRow>(concat!(
        "INSERT INTO extensions.hooks (id, extension_id, hook_point, semantics, priority)
         VALUES ($1, $2, $3, $4, $5) RETURNING ",
        hook_columns!()
    ))
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(extension_id)
    .bind(&hook.point)
    .bind(&hook.semantics)
    .bind(hook.priority.unwrap_or(DEFAULT_PRIORITY))
    .fetch_one(pool)
    .await
}

pub async fn delete_hook(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM extensions.hooks WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}

/// A webhook without its signing secret, which is never read back.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct WebhookRow {
    pub id: String,
    pub url: String,
    pub hook_points: Value,
    pub has_secret: bool,
    pub enabled: bool,
    pub created_at: i64,
}

macro_rules! webhook_columns {
    () => {
        "id, url, hook_points, COALESCE(secret, '') <> '' AS has_secret, enabled,
         (EXTRACT(EPOCH FROM created_at) * 1000)::bigint AS created_at"
    };
}

/// Input for [`create_webhook`] and [`update_webhook`]; on update a field
/// left `None` keeps its value.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookFields {
    pub url: Option<String>,
    pub hook_points: Option<Vec<String>>,
    pub secret: Option<String>,
    pub enabled: Option<bool>,
}

pub async fn list_webhooks(pool: &PgPool) -> Result<Vec<WebhookRow>, sqlx::Error> {
    sqlx::query_as::<_, WebhookRow>(concat!(
        "SELECT ",
        webhook_columns!(),
        " FROM extensions.webhooks ORDER BY extensions.webhooks.created_at LIMIT 1000"
    ))
    .fetch_all(pool)
    .await
}

pub async fn create_webhook(
    pool: &PgPool,
    fields: &WebhookFields,
) -> Result<WebhookRow, sqlx::Error> {
    sqlx::query_as::<_, WebhookRow>(concat!(
        "INSERT INTO extensions.webhooks (id, url, hook_points, secret, enabled)
         VALUES ($1, $2, $3, $4, COALESCE($5, true)) RETURNING ",
        webhook_columns!()
    ))
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(&fields.url)
    .bind(fields.hook_points.as_ref().map(Json))
    .bind(&fields.secret)
    .bind(fields.enabled)
    .fetch_one(pool)
    .await
}

pub async fn update_webhook(
    pool: &PgPool,
    id: &str,
    fields: &WebhookFields,
) -> Result<Option<WebhookRow>, sqlx::Error> {
    sqlx::query_as::<_, WebhookRow>(concat!(
        "UPDATE extensions.webhooks SET
           url = COALESCE($2, url),
           hook_points = COALESCE($3, hook_points),
           secret = COALESCE($4, secret),
           enabled = COALESCE($5, enabled)
         WHERE id = $1 RETURNING ",
        webhook_columns!()
    ))
    .bind(id)
    .bind(&fields.url)
    .bind(fields.hook_points.as_ref().map(Json))
    .bind(&fields.secret)
    .bind(fields.enabled)
    .fetch_optional(pool)
    .await
}

pub async fn delete_webhook(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM extensions.webhooks WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}
