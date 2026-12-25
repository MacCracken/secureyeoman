//! Intent storage — organizational intent documents and their enforcement log
//! (the TS `IntentStorage`).

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::PgPool;

/// A document's metadata, as the TS list serves it.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct IntentMeta {
    pub id: String,
    pub name: String,
    pub api_version: String,
    pub is_active: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct IntentRow {
    #[sqlx(flatten)]
    pub meta: IntentMeta,
    pub doc: Value,
}

impl IntentRow {
    /// The TS `OrgIntentRecord`: the document with its metadata, which wins
    /// over anything of the same name inside the document.
    pub fn to_json(&self) -> Value {
        let mut record = serde_json::json!({
            "goals": [],
            "signals": [],
            "dataSources": [],
            "authorizedActions": [],
            "tradeoffProfiles": [],
            "hardBoundaries": [],
            "policies": [],
            "delegationFramework": { "tenants": [] },
            "context": [],
        });
        if let Some(sections) = record.as_object_mut() {
            for (name, section) in sections.iter_mut() {
                if let Some(stored) = self.doc.get(name).filter(|s| !s.is_null()) {
                    *section = stored.clone();
                }
            }
        }
        record["id"] = self.meta.id.clone().into();
        record["name"] = self.meta.name.clone().into();
        record["apiVersion"] = self.meta.api_version.clone().into();
        record["isActive"] = self.meta.is_active.into();
        record["createdAt"] = self.meta.created_at.into();
        record["updatedAt"] = self.meta.updated_at.into();
        record
    }
}

pub async fn list_intents(pool: &PgPool) -> Result<Vec<IntentMeta>, sqlx::Error> {
    sqlx::query_as::<_, IntentMeta>(
        "SELECT id, name, api_version, is_active, created_at, updated_at
         FROM org_intents ORDER BY created_at DESC, id DESC",
    )
    .fetch_all(pool)
    .await
}

pub async fn get_intent(pool: &PgPool, id: &str) -> Result<Option<IntentRow>, sqlx::Error> {
    sqlx::query_as::<_, IntentRow>("SELECT * FROM org_intents WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

pub async fn active_intent(pool: &PgPool) -> Result<Option<IntentRow>, sqlx::Error> {
    sqlx::query_as::<_, IntentRow>("SELECT * FROM org_intents WHERE is_active LIMIT 1")
        .fetch_optional(pool)
        .await
}

pub async fn create_intent(
    pool: &PgPool,
    name: &str,
    api_version: &str,
    doc: &Value,
) -> Result<IntentRow, sqlx::Error> {
    sqlx::query_as::<_, IntentRow>(
        "INSERT INTO org_intents (id, name, api_version, doc, is_active, created_at, updated_at)
         VALUES ($1, $2, $3, $4, FALSE, $5, $5) RETURNING *",
    )
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(name)
    .bind(api_version)
    .bind(doc)
    .bind(now_ms())
    .fetch_one(pool)
    .await
}

pub async fn update_intent(
    pool: &PgPool,
    id: &str,
    name: &str,
    api_version: &str,
    doc: &Value,
) -> Result<Option<IntentRow>, sqlx::Error> {
    sqlx::query_as::<_, IntentRow>(
        "UPDATE org_intents SET name = $2, api_version = $3, doc = $4, updated_at = $5
         WHERE id = $1 RETURNING *",
    )
    .bind(id)
    .bind(name)
    .bind(api_version)
    .bind(doc)
    .bind(now_ms())
    .fetch_optional(pool)
    .await
}

pub async fn delete_intent(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM org_intents WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}

/// Make `id` the one active document. `None` when it does not exist, in which
/// case the current one stays active.
pub async fn activate_intent(pool: &PgPool, id: &str) -> Result<Option<IntentRow>, sqlx::Error> {
    let mut tx = pool.begin().await?;
    sqlx::query("UPDATE org_intents SET is_active = FALSE WHERE is_active AND id <> $1")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    let row = sqlx::query_as::<_, IntentRow>(
        "UPDATE org_intents SET is_active = TRUE, updated_at = $2 WHERE id = $1 RETURNING *",
    )
    .bind(id)
    .bind(now_ms())
    .fetch_optional(&mut *tx)
    .await?;
    if row.is_some() {
        tx.commit().await?;
    }
    Ok(row)
}

/// An enforcement event, serialized as the TS `EnforcementLogEntry`.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct EnforcementLogRow {
    pub id: String,
    pub event_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub item_id: Option<String>,
    pub rule: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rationale: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action_attempted: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub personality_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
    pub created_at: i64,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnforcementLogFilter {
    pub event_type: Option<String>,
    pub agent_id: Option<String>,
    pub item_id: Option<String>,
    /// Unix milliseconds.
    pub since: Option<i64>,
}

/// Enforcement events, newest first.
pub async fn enforcement_log(
    pool: &PgPool,
    filter: &EnforcementLogFilter,
    limit: i64,
) -> Result<Vec<EnforcementLogRow>, sqlx::Error> {
    sqlx::query_as::<_, EnforcementLogRow>(
        "SELECT * FROM intent_enforcement_log
         WHERE ($1::text IS NULL OR event_type = $1) AND ($2::text IS NULL OR agent_id = $2)
           AND ($3::text IS NULL OR item_id = $3) AND ($4::bigint IS NULL OR created_at >= $4)
         ORDER BY created_at DESC LIMIT $5",
    )
    .bind(&filter.event_type)
    .bind(&filter.agent_id)
    .bind(&filter.item_id)
    .bind(filter.since)
    .bind(limit)
    .fetch_all(pool)
    .await
}

/// When a goal of a document became active and was completed, oldest first.
pub async fn goal_timeline(
    pool: &PgPool,
    intent_id: &str,
    goal_id: &str,
) -> Result<Vec<EnforcementLogRow>, sqlx::Error> {
    sqlx::query_as::<_, EnforcementLogRow>(
        "SELECT * FROM intent_enforcement_log
         WHERE item_id = $1 AND event_type IN ('goal_activated', 'goal_completed')
           AND metadata ->> 'intentId' = $2
         ORDER BY created_at ASC LIMIT 200",
    )
    .bind(goal_id)
    .bind(intent_id)
    .fetch_all(pool)
    .await
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
