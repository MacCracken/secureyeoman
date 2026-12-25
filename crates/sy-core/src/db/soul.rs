//! Soul storage — personalities CRUD via PostgreSQL.

use serde::{Deserialize, Serialize};
use sqlx::{PgConnection, PgExecutor, PgPool};

/// Personality row from soul.personalities table.
#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct PersonalityRow {
    pub id: String,
    pub name: String,
    pub description: String,
    pub system_prompt: String,
    pub traits: serde_json::Value,
    pub sex: String,
    pub voice: String,
    pub preferred_language: String,
    pub default_model: Option<serde_json::Value>,
    pub include_archetypes: bool,
    pub is_active: bool,
    pub body: serde_json::Value,
    pub created_at: i64,
    pub updated_at: i64,
    pub model_fallbacks: serde_json::Value,
    pub is_default: bool,
    pub inject_date_time: bool,
    pub empathy_resonance: bool,
    pub avatar_url: Option<String>,
    pub tenant_id: String,
    pub voice_profile_id: Option<String>,
    pub brain_config: serde_json::Value,
}

/// Body of a personality create or update (the TS `PersonalityCreate` /
/// `PersonalityUpdate`). On update absent fields keep their value and `null`
/// clears the nullable ones.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersonalityInput {
    pub name: Option<String>,
    pub description: Option<String>,
    pub system_prompt: Option<String>,
    pub traits: Option<serde_json::Map<String, serde_json::Value>>,
    pub sex: Option<String>,
    pub voice: Option<String>,
    #[serde(default, deserialize_with = "super::explicit_null")]
    pub voice_profile_id: Option<Option<String>>,
    pub preferred_language: Option<String>,
    #[serde(default, deserialize_with = "super::explicit_null")]
    pub default_model: Option<Option<serde_json::Value>>,
    pub model_fallbacks: Option<Vec<serde_json::Value>>,
    pub include_archetypes: Option<bool>,
    pub inject_date_time: Option<bool>,
    pub empathy_resonance: Option<bool>,
    #[serde(default, deserialize_with = "super::explicit_null")]
    pub avatar_url: Option<Option<String>>,
    /// Capabilities, integration access, active hours, resource policy, …
    pub body: Option<serde_json::Map<String, serde_json::Value>>,
    pub brain_config: Option<serde_json::Map<String, serde_json::Value>>,
}

/// A model choice as the TS `ModelFallbackEntrySchema` defines it.
fn is_model_choice(value: &serde_json::Value) -> bool {
    ["provider", "model"].iter().all(|key| {
        value
            .get(key)
            .and_then(serde_json::Value::as_str)
            .is_some_and(|s| !s.is_empty())
    })
}

impl PersonalityInput {
    /// Validate against the TS `PersonalitySchema` limits. `creating`
    /// requires a name.
    pub fn validate(&self, creating: bool) -> Result<(), String> {
        match self.name.as_deref().map(str::trim) {
            None if creating => return Err("name is required".into()),
            Some("") => return Err("name must not be empty".into()),
            _ => {}
        }
        for (field, value, max) in [
            ("name", &self.name, 100),
            ("description", &self.description, 1000),
            ("systemPrompt", &self.system_prompt, 8000),
            ("voice", &self.voice, 200),
            ("preferredLanguage", &self.preferred_language, 100),
        ] {
            if value.as_ref().is_some_and(|v| v.chars().count() > max) {
                return Err(format!("{field} must be at most {max} characters"));
            }
        }
        const SEXES: &[&str] = &["male", "female", "non-binary", "unspecified"];
        if self.sex.as_deref().is_some_and(|s| !SEXES.contains(&s)) {
            return Err(format!("sex must be one of: {}", SEXES.join(", ")));
        }
        if self.traits.iter().flatten().any(|(_, v)| !v.is_string()) {
            return Err("traits must map names to text".into());
        }
        if let Some(Some(model)) = &self.default_model
            && !is_model_choice(model)
        {
            return Err("defaultModel must be null or have a provider and a model".into());
        }
        if self
            .model_fallbacks
            .as_ref()
            .is_some_and(|list| list.len() > 5 || !list.iter().all(is_model_choice))
        {
            return Err(
                "modelFallbacks must be at most 5 entries, each with a provider and a model".into(),
            );
        }
        Ok(())
    }
}

/// List all personalities.
pub async fn list_personalities(
    pool: &PgPool,
    tenant_id: &str,
) -> Result<Vec<PersonalityRow>, sqlx::Error> {
    sqlx::query_as::<_, PersonalityRow>(
        "SELECT * FROM soul.personalities WHERE tenant_id = $1 ORDER BY is_default DESC, name ASC",
    )
    .bind(tenant_id)
    .fetch_all(pool)
    .await
}

/// Get a personality by ID.
pub async fn get_personality(
    pool: &PgPool,
    id: &str,
    tenant_id: &str,
) -> Result<Option<PersonalityRow>, sqlx::Error> {
    sqlx::query_as::<_, PersonalityRow>(
        "SELECT * FROM soul.personalities WHERE id = $1 AND tenant_id = $2",
    )
    .bind(id)
    .bind(tenant_id)
    .fetch_optional(pool)
    .await
}

/// Get the active personality.
pub async fn get_active_personality(
    db: impl PgExecutor<'_>,
    tenant_id: &str,
) -> Result<Option<PersonalityRow>, sqlx::Error> {
    // The active personality is the default one (`is_active` means "enabled";
    // several can be), as in the TS gateway.
    sqlx::query_as::<_, PersonalityRow>(
        "SELECT * FROM soul.personalities WHERE is_default = true AND tenant_id = $1 LIMIT 1",
    )
    .bind(tenant_id)
    .fetch_optional(db)
    .await
}

/// Create a personality; `input` must already be validated with
/// `creating = true`.
pub async fn create_personality(
    db: impl PgExecutor<'_>,
    id: &str,
    input: &PersonalityInput,
    tenant_id: &str,
) -> Result<PersonalityRow, sqlx::Error> {
    // The TS default body: nothing granted.
    let body = input.body.clone().map_or_else(
        || {
            serde_json::json!({
                "enabled": false,
                "capabilities": [],
                "heartEnabled": true,
                "creationConfig": {
                    "skills": false,
                    "tasks": false,
                    "personalities": false,
                    "experiments": false,
                },
            })
        },
        serde_json::Value::Object,
    );
    sqlx::query_as::<_, PersonalityRow>(
        "INSERT INTO soul.personalities (id, name, description, system_prompt, traits, sex, voice,
             voice_profile_id, preferred_language, default_model, model_fallbacks,
             include_archetypes, inject_date_time, empathy_resonance, avatar_url, body,
             brain_config, created_at, updated_at, tenant_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17,
                 $18, $18, $19)
         RETURNING *",
    )
    .bind(id)
    .bind(input.name.as_deref().map(str::trim).unwrap_or_default())
    .bind(input.description.as_deref().unwrap_or_default())
    .bind(input.system_prompt.as_deref().unwrap_or_default())
    .bind(serde_json::json!(input.traits.clone().unwrap_or_default()))
    .bind(input.sex.as_deref().unwrap_or("unspecified"))
    .bind(input.voice.as_deref().unwrap_or_default())
    .bind(input.voice_profile_id.as_ref().and_then(Option::as_deref))
    .bind(input.preferred_language.as_deref().unwrap_or_default())
    .bind(input.default_model.as_ref().and_then(Option::as_ref))
    .bind(serde_json::json!(
        input.model_fallbacks.as_deref().unwrap_or_default()
    ))
    .bind(input.include_archetypes.unwrap_or(true))
    .bind(input.inject_date_time.unwrap_or(false))
    .bind(input.empathy_resonance.unwrap_or(false))
    .bind(input.avatar_url.as_ref().and_then(Option::as_deref))
    .bind(body)
    .bind(serde_json::json!(
        input.brain_config.clone().unwrap_or_default()
    ))
    .bind(now_ms())
    .bind(tenant_id)
    .fetch_one(db)
    .await
}

/// Update a personality; absent fields keep their value. `None` if it does
/// not exist.
pub async fn update_personality(
    pool: &PgPool,
    id: &str,
    input: &PersonalityInput,
    tenant_id: &str,
) -> Result<Option<PersonalityRow>, sqlx::Error> {
    sqlx::query_as::<_, PersonalityRow>(
        "UPDATE soul.personalities SET
            name = COALESCE($3, name),
            description = COALESCE($4, description),
            system_prompt = COALESCE($5, system_prompt),
            traits = COALESCE($6, traits),
            sex = COALESCE($7, sex),
            voice = COALESCE($8, voice),
            voice_profile_id = CASE WHEN $9 THEN $10 ELSE voice_profile_id END,
            preferred_language = COALESCE($11, preferred_language),
            default_model = CASE WHEN $12 THEN $13 ELSE default_model END,
            model_fallbacks = COALESCE($14, model_fallbacks),
            include_archetypes = COALESCE($15, include_archetypes),
            inject_date_time = COALESCE($16, inject_date_time),
            empathy_resonance = COALESCE($17, empathy_resonance),
            avatar_url = CASE WHEN $18 THEN $19 ELSE avatar_url END,
            body = COALESCE($20, body),
            brain_config = COALESCE($21, brain_config),
            updated_at = $22,
            version = version + 1
         WHERE id = $1 AND tenant_id = $2
         RETURNING *",
    )
    .bind(id)
    .bind(tenant_id)
    .bind(input.name.as_deref().map(str::trim))
    .bind(input.description.as_deref())
    .bind(input.system_prompt.as_deref())
    .bind(input.traits.as_ref().map(|v| serde_json::json!(v)))
    .bind(input.sex.as_deref())
    .bind(input.voice.as_deref())
    .bind(input.voice_profile_id.is_some())
    .bind(input.voice_profile_id.as_ref().and_then(Option::as_deref))
    .bind(input.preferred_language.as_deref())
    .bind(input.default_model.is_some())
    .bind(input.default_model.as_ref().and_then(Option::as_ref))
    .bind(input.model_fallbacks.as_ref().map(|v| serde_json::json!(v)))
    .bind(input.include_archetypes)
    .bind(input.inject_date_time)
    .bind(input.empathy_resonance)
    .bind(input.avatar_url.is_some())
    .bind(input.avatar_url.as_ref().and_then(Option::as_deref))
    .bind(input.body.as_ref().map(|v| serde_json::json!(v)))
    .bind(input.brain_config.as_ref().map(|v| serde_json::json!(v)))
    .bind(now_ms())
    .fetch_optional(pool)
    .await
}

/// Enable or disable one personality (`is_active`). `false` if it does not exist.
pub async fn set_personality_enabled(
    pool: &PgPool,
    id: &str,
    tenant_id: &str,
    enabled: bool,
) -> Result<bool, sqlx::Error> {
    let result = sqlx::query(
        "UPDATE soul.personalities SET is_active = $1, updated_at = $2 WHERE id = $3 AND tenant_id = $4",
    )
    .bind(enabled)
    .bind(now_ms())
    .bind(id)
    .bind(tenant_id)
    .execute(pool)
    .await?;
    Ok(result.rows_affected() > 0)
}

/// Make `id` the active personality: the default and the only enabled one
/// (the TS `setActivePersonality`). `false`, changing nothing, if it does not
/// exist.
pub async fn activate_personality(
    pool: &PgPool,
    id: &str,
    tenant_id: &str,
) -> Result<bool, sqlx::Error> {
    let mut tx = pool.begin().await?;
    let found = activate(&mut tx, id, tenant_id).await?;
    tx.commit().await?;
    Ok(found)
}

async fn activate(conn: &mut PgConnection, id: &str, tenant_id: &str) -> Result<bool, sqlx::Error> {
    let found = sqlx::query(
        "UPDATE soul.personalities SET is_active = true, is_default = true, updated_at = $1
         WHERE id = $2 AND tenant_id = $3",
    )
    .bind(now_ms())
    .bind(id)
    .bind(tenant_id)
    .execute(&mut *conn)
    .await?
    .rows_affected()
        > 0;
    if !found {
        return Ok(false);
    }
    sqlx::query(
        "UPDATE soul.personalities SET is_active = false, is_default = false
         WHERE tenant_id = $1 AND id <> $2 AND (is_active OR is_default)",
    )
    .bind(tenant_id)
    .bind(id)
    .execute(conn)
    .await?;
    Ok(true)
}

/// Make `id` the default (active) personality without changing which ones are
/// enabled. `false`, changing nothing, if it does not exist.
pub async fn set_default_personality(
    pool: &PgPool,
    id: &str,
    tenant_id: &str,
) -> Result<bool, sqlx::Error> {
    let mut tx = pool.begin().await?;
    let found = sqlx::query(
        "UPDATE soul.personalities SET is_default = true, updated_at = $1 WHERE id = $2 AND tenant_id = $3",
    )
    .bind(now_ms())
    .bind(id)
    .bind(tenant_id)
    .execute(&mut *tx)
    .await?
    .rows_affected()
        > 0;
    if !found {
        return Ok(false);
    }
    sqlx::query(
        "UPDATE soul.personalities SET is_default = false
         WHERE tenant_id = $1 AND id <> $2 AND is_default",
    )
    .bind(tenant_id)
    .bind(id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(true)
}

/// Leave no personality as the default.
pub async fn clear_default_personality(pool: &PgPool, tenant_id: &str) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE soul.personalities SET is_default = false WHERE tenant_id = $1 AND is_default",
    )
    .bind(tenant_id)
    .execute(pool)
    .await?;
    Ok(())
}

/// The outcome of [`delete_personality`].
#[derive(Debug, PartialEq, Eq)]
pub enum PersonalityDeletion {
    Deleted,
    NotFound,
    /// The built-in default personality.
    IsDefault,
    /// The active personality (TS refuses: nothing would answer chats).
    IsActive,
    /// Its resource policy sets `deletionMode: "manual"` (TS refuses).
    Manual,
}

/// Delete a personality, unless it is the default or the active one, or its
/// resource policy blocks deletion — checked and deleted in one statement,
/// so a concurrent activation cannot slip between the check and the delete.
pub async fn delete_personality(
    pool: &PgPool,
    id: &str,
    tenant_id: &str,
) -> Result<PersonalityDeletion, sqlx::Error> {
    let deleted = sqlx::query(
        "DELETE FROM soul.personalities
         WHERE id = $1 AND tenant_id = $2 AND is_default = false AND is_active = false
           AND COALESCE(body->'resourcePolicy'->>'deletionMode', 'auto') <> 'manual'",
    )
    .bind(id)
    .bind(tenant_id)
    .execute(pool)
    .await?
    .rows_affected();
    if deleted > 0 {
        return Ok(PersonalityDeletion::Deleted);
    }
    let row: Option<(bool, bool, Option<String>)> = sqlx::query_as(
        "SELECT is_default, is_active, body->'resourcePolicy'->>'deletionMode'
         FROM soul.personalities WHERE id = $1 AND tenant_id = $2",
    )
    .bind(id)
    .bind(tenant_id)
    .fetch_optional(pool)
    .await?;
    Ok(match row {
        None => PersonalityDeletion::NotFound,
        Some((true, _, _)) => PersonalityDeletion::IsDefault,
        Some((_, true, _)) => PersonalityDeletion::IsActive,
        Some((_, _, mode)) if mode.as_deref() == Some("manual") => PersonalityDeletion::Manual,
        // Changed between the two statements; report it as not deleted.
        Some(_) => PersonalityDeletion::NotFound,
    })
}

/// The `soul.meta` key of the agent's name.
const AGENT_NAME: &str = "agent_name";

/// The name given to the agent, if it has one.
pub async fn get_agent_name(pool: &PgPool) -> Result<Option<String>, sqlx::Error> {
    get_meta(pool, AGENT_NAME).await
}

pub async fn set_agent_name(db: impl PgExecutor<'_>, name: &str) -> Result<(), sqlx::Error> {
    set_meta(db, AGENT_NAME, name).await
}

/// Whether there is any personality to answer with.
pub async fn has_personality(pool: &PgPool, tenant_id: &str) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM soul.personalities WHERE tenant_id = $1)")
        .bind(tenant_id)
        .fetch_one(pool)
        .await
}

/// Name the agent and make a new personality its active one, all or nothing:
/// half an onboarding would count as a finished one. `input` must already be
/// validated with `creating = true`.
pub async fn complete_onboarding(
    pool: &PgPool,
    agent_name: &str,
    id: &str,
    input: &PersonalityInput,
    tenant_id: &str,
) -> Result<Option<PersonalityRow>, sqlx::Error> {
    let mut tx = pool.begin().await?;
    set_agent_name(&mut *tx, agent_name).await?;
    create_personality(&mut *tx, id, input, tenant_id).await?;
    activate(&mut tx, id, tenant_id).await?;
    let active = get_active_personality(&mut *tx, tenant_id).await?;
    tx.commit().await?;
    Ok(active)
}

/// A `soul.meta` value (soul config overrides, …) by key.
pub async fn get_meta(pool: &PgPool, key: &str) -> Result<Option<String>, sqlx::Error> {
    sqlx::query_scalar("SELECT value FROM soul.meta WHERE key = $1")
        .bind(key)
        .fetch_optional(pool)
        .await
}

/// Insert or replace a `soul.meta` value.
pub async fn set_meta(db: impl PgExecutor<'_>, key: &str, value: &str) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO soul.meta (key, value, updated_at) VALUES ($1, $2, $3)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at",
    )
    .bind(key)
    .bind(value)
    .bind(now_ms())
    .execute(db)
    .await?;
    Ok(())
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
