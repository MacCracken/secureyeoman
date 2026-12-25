//! Simulation storage — the tick configuration, places and relationships the
//! TS simulation engine kept in the `simulation` schema. (Moods are in
//! [`super::personalities`].)

use serde::Serialize;
use serde_json::Value;
use sqlx::PgPool;

#[derive(Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct TickConfig {
    pub id: String,
    pub personality_id: String,
    pub mode: String,
    pub tick_interval_ms: i64,
    pub time_scale: f64,
    pub paused: bool,
    pub current_tick: i64,
    pub sim_time_epoch: i64,
    pub last_tick_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

pub async fn get_tick_config(
    pool: &PgPool,
    personality_id: &str,
) -> Result<Option<TickConfig>, sqlx::Error> {
    sqlx::query_as::<_, TickConfig>(
        "SELECT id, personality_id, mode, tick_interval_ms, time_scale, paused, current_tick,
                sim_time_epoch, last_tick_at, created_at, updated_at
         FROM simulation.tick_configs WHERE personality_id = $1",
    )
    .bind(personality_id)
    .fetch_optional(pool)
    .await
}

/// Mark the simulation paused; `None` when there is none.
pub async fn pause_tick(
    pool: &PgPool,
    personality_id: &str,
) -> Result<Option<TickConfig>, sqlx::Error> {
    sqlx::query("UPDATE simulation.tick_configs SET paused = true, updated_at = $2 WHERE personality_id = $1")
        .bind(personality_id)
        .bind(chrono::Utc::now().timestamp_millis())
        .execute(pool)
        .await?;
    get_tick_config(pool, personality_id).await
}

pub async fn delete_tick_config(pool: &PgPool, personality_id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM simulation.tick_configs WHERE personality_id = $1")
        .bind(personality_id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}

#[derive(Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct EntityLocation {
    pub id: String,
    pub personality_id: String,
    pub entity_id: String,
    pub entity_type: String,
    pub zone_id: String,
    pub x: f64,
    pub y: f64,
    pub z: f64,
    pub heading: f64,
    pub speed: f64,
    pub metadata: Value,
    pub updated_at: i64,
}

pub async fn list_entities(
    pool: &PgPool,
    personality_id: &str,
    limit: i64,
) -> Result<Vec<EntityLocation>, sqlx::Error> {
    sqlx::query_as::<_, EntityLocation>(
        "SELECT id, personality_id, entity_id, entity_type, zone_id, x, y, z, heading, speed,
                metadata, updated_at
         FROM simulation.entity_locations WHERE personality_id = $1
         ORDER BY updated_at DESC, id LIMIT $2",
    )
    .bind(personality_id)
    .bind(limit)
    .fetch_all(pool)
    .await
}

#[derive(Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct SpatialZone {
    pub id: String,
    pub personality_id: String,
    pub zone_id: String,
    pub name: String,
    pub min_x: f64,
    pub min_y: f64,
    pub max_x: f64,
    pub max_y: f64,
    pub properties: Value,
    pub created_at: i64,
}

pub async fn list_zones(
    pool: &PgPool,
    personality_id: &str,
    limit: i64,
) -> Result<Vec<SpatialZone>, sqlx::Error> {
    sqlx::query_as::<_, SpatialZone>(
        "SELECT id, personality_id, zone_id, name, min_x, min_y, max_x, max_y, properties,
                created_at
         FROM simulation.spatial_zones WHERE personality_id = $1
         ORDER BY created_at, id LIMIT $2",
    )
    .bind(personality_id)
    .bind(limit)
    .fetch_all(pool)
    .await
}

#[derive(Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct Relationship {
    pub id: String,
    pub personality_id: String,
    pub source_entity_id: String,
    pub target_entity_id: String,
    #[serde(rename = "type")]
    #[sqlx(rename = "type")]
    pub kind: String,
    pub affinity: f64,
    pub trust: f64,
    pub interaction_count: i32,
    pub decay_rate: f64,
    pub metadata: Value,
    pub created_at: i64,
    pub updated_at: i64,
}

pub async fn list_relationships(
    pool: &PgPool,
    personality_id: &str,
    limit: i64,
) -> Result<Vec<Relationship>, sqlx::Error> {
    sqlx::query_as::<_, Relationship>(
        "SELECT id, personality_id, source_entity_id, target_entity_id, type, affinity, trust,
                interaction_count, decay_rate, metadata, created_at, updated_at
         FROM simulation.entity_relationships WHERE personality_id = $1
         ORDER BY updated_at DESC, id LIMIT $2",
    )
    .bind(personality_id)
    .bind(limit)
    .fetch_all(pool)
    .await
}

#[derive(Debug, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct EntityGroup {
    pub id: String,
    pub personality_id: String,
    pub group_id: String,
    pub name: String,
    pub members: Vec<String>,
    pub metadata: Value,
    pub created_at: i64,
}

pub async fn list_groups(
    pool: &PgPool,
    personality_id: &str,
    limit: i64,
) -> Result<Vec<EntityGroup>, sqlx::Error> {
    sqlx::query_as::<_, EntityGroup>(
        "SELECT id, personality_id, group_id, name, members, metadata, created_at
         FROM simulation.entity_groups WHERE personality_id = $1
         ORDER BY created_at, id LIMIT $2",
    )
    .bind(personality_id)
    .bind(limit)
    .fetch_all(pool)
    .await
}
