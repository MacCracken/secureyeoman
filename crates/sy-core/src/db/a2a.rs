//! A2A storage — the agent-to-agent peer registry (`a2a.peers`,
//! `a2a.capabilities`) and message history (`a2a.messages`), as the TS
//! `A2AStorage` kept them.

use serde::{Deserialize, Serialize};
use sqlx::PgPool;
use sqlx::types::Json;

/// A peer with its capabilities, serialized as the TS `PeerAgent`.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct A2aPeerRow {
    pub id: String,
    pub name: String,
    pub url: String,
    pub public_key: String,
    pub trust_level: String,
    pub status: String,
    /// Unix ms.
    pub last_seen: i64,
    pub capabilities: Json<Vec<Capability>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Capability {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub version: String,
}

/// Every read of a peer selects these columns of `peers p`.
macro_rules! select_peer {
    ($rest:literal) => {
        concat!(
            "SELECT p.id, p.name, p.url, p.public_key, p.trust_level, p.status,
                (EXTRACT(EPOCH FROM p.last_seen) * 1000)::bigint AS last_seen,
                COALESCE((SELECT jsonb_agg(jsonb_build_object('name', c.name,
                    'description', c.description, 'version', c.version) ORDER BY c.name)
                  FROM a2a.capabilities c WHERE c.peer_id = p.id), '[]'::jsonb) AS capabilities
             FROM a2a.peers p ",
            $rest
        )
    };
}

/// Matching peers, most recently seen first, and how many match in all.
pub async fn list_peers(
    pool: &PgPool,
    status: Option<&str>,
    trust_level: Option<&str>,
    limit: i64,
    offset: i64,
) -> Result<(Vec<A2aPeerRow>, i64), sqlx::Error> {
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM a2a.peers
         WHERE ($1::text IS NULL OR status = $1) AND ($2::text IS NULL OR trust_level = $2)",
    )
    .bind(status)
    .bind(trust_level)
    .fetch_one(pool)
    .await?;
    let rows = sqlx::query_as::<_, A2aPeerRow>(select_peer!(
        "WHERE ($1::text IS NULL OR p.status = $1) AND ($2::text IS NULL OR p.trust_level = $2)
         ORDER BY p.last_seen DESC, p.id DESC LIMIT $3 OFFSET $4"
    ))
    .bind(status)
    .bind(trust_level)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

pub async fn get_peer(pool: &PgPool, id: &str) -> Result<Option<A2aPeerRow>, sqlx::Error> {
    sqlx::query_as::<_, A2aPeerRow>(select_peer!("WHERE p.id = $1"))
        .bind(id)
        .fetch_optional(pool)
        .await
}

/// A peer to register; it starts out untrusted.
#[derive(Debug, PartialEq)]
pub struct NewPeer {
    pub id: String,
    pub name: String,
    pub url: String,
    pub public_key: String,
    pub status: &'static str,
    pub capabilities: Vec<Capability>,
}

/// Register a peer. An id that is taken is a unique violation, never an
/// update: the id is the remote's own claim, and it must not replace — and
/// inherit the trust of — another peer.
pub async fn add_peer(pool: &PgPool, peer: &NewPeer) -> Result<(), sqlx::Error> {
    let mut tx = pool.begin().await?;
    sqlx::query(
        "INSERT INTO a2a.peers (id, name, url, public_key, trust_level, status, last_seen)
         VALUES ($1, $2, $3, $4, 'untrusted', $5, now())",
    )
    .bind(&peer.id)
    .bind(&peer.name)
    .bind(&peer.url)
    .bind(&peer.public_key)
    .bind(peer.status)
    .execute(&mut *tx)
    .await?;
    // One statement, however many the agent claims to have.
    sqlx::query(
        "INSERT INTO a2a.capabilities (id, peer_id, name, description, version)
         SELECT gen_random_uuid()::text, $1, c.name, c.description, c.version
         FROM jsonb_to_recordset($2) AS c(name text, description text, version text)",
    )
    .bind(&peer.id)
    .bind(Json(&peer.capabilities))
    .execute(&mut *tx)
    .await?;
    tx.commit().await
}

/// Remove a peer; its capabilities go with it (FK cascade).
pub async fn remove_peer(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM a2a.peers WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}

pub async fn update_trust(pool: &PgPool, id: &str, trust_level: &str) -> Result<bool, sqlx::Error> {
    let result =
        sqlx::query("UPDATE a2a.peers SET trust_level = $2, updated_at = now() WHERE id = $1")
            .bind(id)
            .bind(trust_level)
            .execute(pool)
            .await?;
    Ok(result.rows_affected() > 0)
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct A2aMessageRow {
    pub id: String,
    pub r#type: String,
    pub from_peer_id: String,
    pub to_peer_id: String,
    pub payload: serde_json::Value,
    /// Unix ms.
    pub timestamp: i64,
}

/// Messages to or from `peer_id` (or all), newest first, and the total.
pub async fn list_messages(
    pool: &PgPool,
    peer_id: Option<&str>,
    limit: i64,
    offset: i64,
) -> Result<(Vec<A2aMessageRow>, i64), sqlx::Error> {
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM a2a.messages
         WHERE $1::text IS NULL OR from_peer_id = $1 OR to_peer_id = $1",
    )
    .bind(peer_id)
    .fetch_one(pool)
    .await?;
    let rows = sqlx::query_as::<_, A2aMessageRow>(
        "SELECT id, type, from_peer_id, to_peer_id, payload,
                (EXTRACT(EPOCH FROM timestamp) * 1000)::bigint AS timestamp
         FROM a2a.messages WHERE $1::text IS NULL OR from_peer_id = $1 OR to_peer_id = $1
         ORDER BY a2a.messages.timestamp DESC, id DESC LIMIT $2 OFFSET $3",
    )
    .bind(peer_id)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}
