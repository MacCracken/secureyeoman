//! Federation storage — peer instances (`federation.peers`), as the TS
//! `FederationStorage` kept them, and federated learning.
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sqlx::PgPool;
use sqlx::types::Json;

/// A peer without its shared secret, which no list or lookup selects.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct FederationPeerRow {
    pub id: String,
    pub name: String,
    pub url: String,
    pub status: String,
    pub features: serde_json::Value,
    pub last_seen: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

pub async fn list_peers(pool: &PgPool) -> Result<Vec<FederationPeerRow>, sqlx::Error> {
    sqlx::query_as::<_, FederationPeerRow>(
        "SELECT id, name, url, status, features, last_seen, created_at, updated_at
         FROM federation.peers ORDER BY created_at ASC, id ASC",
    )
    .fetch_all(pool)
    .await
}

/// Store a peer. The secret is kept as its SHA-256 (to recognise the peer's
/// own requests) and encrypted (to authenticate ours); the URL is unique.
pub async fn create_peer(
    pool: &PgPool,
    id: &str,
    name: &str,
    url: &str,
    secret_hash: &str,
    secret_enc: &str,
) -> Result<FederationPeerRow, sqlx::Error> {
    sqlx::query_as::<_, FederationPeerRow>(
        "INSERT INTO federation.peers (id, name, url, shared_secret_hash, shared_secret_enc)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, name, url, status, features, last_seen, created_at, updated_at",
    )
    .bind(id)
    .bind(name)
    .bind(url)
    .bind(secret_hash)
    .bind(secret_enc)
    .fetch_one(pool)
    .await
}

/// Delete a peer by ID.
pub async fn delete_peer(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM federation.peers WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}

/// What a peer may be used for; absent flags keep their value.
#[derive(Debug, Default, Serialize, Deserialize)]
pub struct PeerFeatures {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub knowledge: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub marketplace: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub personalities: Option<bool>,
}

pub async fn update_peer_features(
    pool: &PgPool,
    id: &str,
    features: &PeerFeatures,
) -> Result<bool, sqlx::Error> {
    let result = sqlx::query(
        "UPDATE federation.peers SET features = features || $2, updated_at = now() WHERE id = $1",
    )
    .bind(id)
    .bind(Json(features))
    .execute(pool)
    .await?;
    Ok(result.rows_affected() > 0)
}

/// Where a peer is and its encrypted secret, to call it.
pub async fn peer_credentials(
    pool: &PgPool,
    id: &str,
) -> Result<Option<(String, String)>, sqlx::Error> {
    sqlx::query_as("SELECT url, shared_secret_enc FROM federation.peers WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

/// Record the outcome of a health check on the peer and in the sync log.
pub async fn record_peer_health(pool: &PgPool, id: &str, online: bool) -> Result<(), sqlx::Error> {
    let mut tx = pool.begin().await?;
    let updated = sqlx::query(
        "UPDATE federation.peers SET
           status = CASE WHEN $2 THEN 'online' ELSE 'offline' END,
           last_seen = CASE WHEN $2 THEN now() ELSE last_seen END,
           updated_at = now()
         WHERE id = $1",
    )
    .bind(id)
    .bind(online)
    .execute(&mut *tx)
    .await?;
    // The peer may have been removed while it was being called.
    if updated.rows_affected() > 0 {
        sqlx::query(
            "INSERT INTO federation.sync_log (id, peer_id, type, status)
             VALUES ($1, $2, 'health_check', CASE WHEN $3 THEN 'success' ELSE 'error' END)",
        )
        .bind(uuid::Uuid::now_v7().to_string())
        .bind(id)
        .bind(online)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await
}

// ---------------------------------------------------------------------------
// Federated learning — the `federated` schema, times in Unix ms (TS
// `FederatedStore`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct FederatedSessionRow {
    pub id: String,
    pub name: String,
    pub description: String,
    pub model_id: String,
    pub aggregation_strategy: String,
    pub privacy: serde_json::Value,
    pub min_participants: i32,
    pub max_rounds: i32,
    pub current_round: i32,
    pub convergence_threshold: f64,
    pub status: String,
    pub participant_ids: serde_json::Value,
    pub created_at: i64,
    pub updated_at: i64,
    pub tenant_id: String,
}

/// Sessions (of one status, when given), newest first, and the total.
pub async fn list_federated_sessions(
    pool: &PgPool,
    status: Option<&str>,
    limit: i64,
    offset: i64,
) -> Result<(Vec<FederatedSessionRow>, i64), sqlx::Error> {
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM federated.sessions WHERE $1::text IS NULL OR status = $1",
    )
    .bind(status)
    .fetch_one(pool)
    .await?;
    let rows = sqlx::query_as::<_, FederatedSessionRow>(
        "SELECT * FROM federated.sessions WHERE $1::text IS NULL OR status = $1
         ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3",
    )
    .bind(status)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

pub async fn get_federated_session(
    pool: &PgPool,
    session_id: &str,
) -> Result<Option<FederatedSessionRow>, sqlx::Error> {
    sqlx::query_as::<_, FederatedSessionRow>("SELECT * FROM federated.sessions WHERE id = $1")
        .bind(session_id)
        .fetch_optional(pool)
        .await
}

/// Move a session to `status` if it is in one of the `from` states; the
/// session as it then is, or `None`.
pub async fn set_federated_session_status(
    pool: &PgPool,
    session_id: &str,
    from: &[&str],
    status: &str,
) -> Result<Option<FederatedSessionRow>, sqlx::Error> {
    sqlx::query_as::<_, FederatedSessionRow>(
        "UPDATE federated.sessions SET status = $3, updated_at = $4
         WHERE id = $1 AND status = ANY($2) RETURNING *",
    )
    .bind(session_id)
    .bind(from)
    .bind(status)
    .bind(Utc::now().timestamp_millis())
    .fetch_optional(pool)
    .await
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct FederatedParticipantRow {
    pub id: String,
    pub peer_id: String,
    pub name: String,
    pub status: String,
    pub dataset_size: i32,
    pub last_heartbeat: i64,
    pub rounds_participated: i32,
    /// Spelled as in the shared TS schema.
    #[serde(rename = "contributiionWeight")]
    pub contribution_weight: f64,
    pub registered_at: i64,
    pub tenant_id: String,
}

/// Participants (of one status, when given), newest first, and the total.
pub async fn list_federated_participants(
    pool: &PgPool,
    status: Option<&str>,
    limit: i64,
    offset: i64,
) -> Result<(Vec<FederatedParticipantRow>, i64), sqlx::Error> {
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM federated.participants WHERE $1::text IS NULL OR status = $1",
    )
    .bind(status)
    .fetch_one(pool)
    .await?;
    let rows = sqlx::query_as::<_, FederatedParticipantRow>(
        "SELECT * FROM federated.participants WHERE $1::text IS NULL OR status = $1
         ORDER BY registered_at DESC, id DESC LIMIT $2 OFFSET $3",
    )
    .bind(status)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

pub async fn register_federated_participant(
    pool: &PgPool,
    id: &str,
    peer_id: &str,
    name: &str,
    dataset_size: i32,
) -> Result<FederatedParticipantRow, sqlx::Error> {
    sqlx::query_as::<_, FederatedParticipantRow>(
        "INSERT INTO federated.participants
           (id, peer_id, name, dataset_size, last_heartbeat, registered_at)
         VALUES ($1, $2, $3, $4, $5, $5) RETURNING *",
    )
    .bind(id)
    .bind(peer_id)
    .bind(name)
    .bind(dataset_size)
    .bind(Utc::now().timestamp_millis())
    .fetch_one(pool)
    .await
}

pub async fn participant_heartbeat(
    pool: &PgPool,
    participant_id: &str,
) -> Result<bool, sqlx::Error> {
    let result = sqlx::query(
        "UPDATE federated.participants SET last_heartbeat = $2, status = 'active' WHERE id = $1",
    )
    .bind(participant_id)
    .bind(Utc::now().timestamp_millis())
    .execute(pool)
    .await?;
    Ok(result.rows_affected() > 0)
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct FederatedRoundRow {
    pub id: String,
    pub session_id: String,
    pub round_number: i32,
    pub status: String,
    pub aggregation_strategy: String,
    pub global_model_version: String,
    pub participant_ids: serde_json::Value,
    pub updates_received: i32,
    pub updates_required: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub global_loss: Option<f64>,
    pub global_metrics: serde_json::Value,
    pub privacy: serde_json::Value,
    pub started_at: i64,
    pub completed_at: i64,
    pub created_at: i64,
    pub tenant_id: String,
}

/// A session's rounds, latest first.
pub async fn list_session_rounds(
    pool: &PgPool,
    session_id: &str,
) -> Result<Vec<FederatedRoundRow>, sqlx::Error> {
    sqlx::query_as::<_, FederatedRoundRow>(
        "SELECT * FROM federated.rounds WHERE session_id = $1 ORDER BY round_number DESC",
    )
    .bind(session_id)
    .fetch_all(pool)
    .await
}

pub async fn get_round(
    pool: &PgPool,
    round_id: &str,
) -> Result<Option<FederatedRoundRow>, sqlx::Error> {
    sqlx::query_as::<_, FederatedRoundRow>("SELECT * FROM federated.rounds WHERE id = $1")
        .bind(round_id)
        .fetch_optional(pool)
        .await
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ModelUpdateRow {
    pub participant_id: String,
    pub round_id: String,
    pub gradient_checksum: String,
    pub dataset_size_seen: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub training_loss: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub validation_loss: Option<f64>,
    pub metrics_json: serde_json::Value,
    pub submitted_at: i64,
    pub privacy_noise_applied: bool,
}

/// A round's model updates, in the order they came.
pub async fn list_round_updates(
    pool: &PgPool,
    round_id: &str,
) -> Result<Vec<ModelUpdateRow>, sqlx::Error> {
    sqlx::query_as::<_, ModelUpdateRow>(
        "SELECT * FROM federated.model_updates WHERE round_id = $1 ORDER BY submitted_at, id",
    )
    .bind(round_id)
    .fetch_all(pool)
    .await
}
