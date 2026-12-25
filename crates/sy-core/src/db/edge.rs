//! Edge fleet storage — `edge.nodes`, `edge.deployments` and
//! `edge.ota_updates`, as the TS `EdgeStore` kept them.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sqlx::PgPool;

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct EdgeNodeRow {
    pub id: String,
    pub peer_id: Option<String>,
    pub node_id: String,
    pub hostname: String,
    pub arch: String,
    pub platform: String,
    pub total_memory_mb: i32,
    pub cpu_cores: i32,
    pub has_gpu: bool,
    pub tags: Vec<String>,
    pub bandwidth_mbps: Option<i32>,
    pub latency_ms: Option<i32>,
    pub wireguard_pubkey: Option<String>,
    pub wireguard_endpoint: Option<String>,
    pub wireguard_ip: Option<String>,
    pub current_version: String,
    pub last_update_check: Option<DateTime<Utc>>,
    pub status: String,
    pub last_heartbeat: Option<DateTime<Utc>>,
    pub registered_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// What a node says about itself when it registers.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewNode {
    #[serde(default)]
    pub node_id: String,
    #[serde(default)]
    pub hostname: String,
    #[serde(default = "default_arch")]
    pub arch: String,
    #[serde(default = "default_platform")]
    pub platform: String,
    #[serde(default)]
    pub total_memory_mb: i32,
    #[serde(default)]
    pub cpu_cores: i32,
    #[serde(default)]
    pub has_gpu: bool,
    #[serde(default)]
    pub tags: Vec<String>,
    pub current_version: Option<String>,
    pub peer_id: Option<String>,
    pub bandwidth_mbps: Option<i32>,
    pub latency_ms: Option<i32>,
}

fn default_arch() -> String {
    "x64".into()
}

fn default_platform() -> String {
    "linux".into()
}

/// Which nodes to list; `None` matches all.
#[derive(Debug, Default)]
pub struct NodeFilter<'a> {
    pub status: Option<&'a str>,
    pub arch: Option<&'a str>,
    /// Nodes that carry every one of these.
    pub tags: Option<&'a [String]>,
}

/// Matching nodes, most recently seen first, and how many match in all.
pub async fn list_nodes(
    pool: &PgPool,
    filter: &NodeFilter<'_>,
    limit: i64,
    offset: i64,
) -> Result<(Vec<EdgeNodeRow>, i64), sqlx::Error> {
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM edge.nodes
         WHERE ($1::text IS NULL OR status = $1) AND ($2::text IS NULL OR arch = $2)
           AND ($3::text[] IS NULL OR tags @> $3)",
    )
    .bind(filter.status)
    .bind(filter.arch)
    .bind(filter.tags)
    .fetch_one(pool)
    .await?;
    let rows = sqlx::query_as::<_, EdgeNodeRow>(
        "SELECT * FROM edge.nodes
         WHERE ($1::text IS NULL OR status = $1) AND ($2::text IS NULL OR arch = $2)
           AND ($3::text[] IS NULL OR tags @> $3)
         ORDER BY last_heartbeat DESC NULLS LAST, id LIMIT $4 OFFSET $5",
    )
    .bind(filter.status)
    .bind(filter.arch)
    .bind(filter.tags)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

/// Add a node, or refresh the one with the same `node_id`. `status` is what a
/// new node starts with; one seen again is online, unless it was
/// decommissioned: restarting a node does not undo that.
pub async fn upsert_node(
    db: impl sqlx::PgExecutor<'_>,
    node: &NewNode,
    status: &str,
) -> Result<EdgeNodeRow, sqlx::Error> {
    sqlx::query_as::<_, EdgeNodeRow>(
        "INSERT INTO edge.nodes AS n (node_id, hostname, arch, platform, total_memory_mb,
            cpu_cores, has_gpu, tags, current_version, peer_id, bandwidth_mbps, latency_ms, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, COALESCE($9, 'unknown'), $10, $11, $12, $13)
         ON CONFLICT (node_id) DO UPDATE SET
            hostname = EXCLUDED.hostname,
            arch = EXCLUDED.arch,
            platform = EXCLUDED.platform,
            total_memory_mb = EXCLUDED.total_memory_mb,
            cpu_cores = EXCLUDED.cpu_cores,
            has_gpu = EXCLUDED.has_gpu,
            tags = EXCLUDED.tags,
            current_version = COALESCE($9, n.current_version),
            peer_id = COALESCE(EXCLUDED.peer_id, n.peer_id),
            bandwidth_mbps = COALESCE(EXCLUDED.bandwidth_mbps, n.bandwidth_mbps),
            latency_ms = COALESCE(EXCLUDED.latency_ms, n.latency_ms),
            status = CASE WHEN n.status = 'decommissioned' THEN n.status ELSE 'online' END,
            last_heartbeat = now(),
            updated_at = now()
         RETURNING *",
    )
    .bind(&node.node_id)
    .bind(&node.hostname)
    .bind(&node.arch)
    .bind(&node.platform)
    .bind(node.total_memory_mb)
    .bind(node.cpu_cores)
    .bind(node.has_gpu)
    .bind(&node.tags)
    .bind(node.current_version.as_deref())
    .bind(node.peer_id.as_deref())
    .bind(node.bandwidth_mbps)
    .bind(node.latency_ms)
    .bind(status)
    .fetch_one(db)
    .await
}

/// Register a node that has just called in, with an A2A peer of its own at
/// `url`; the node and the peer's id. A node seen before keeps its peer, and
/// that peer the trust it was given.
pub async fn register_self(
    pool: &PgPool,
    node: &NewNode,
    name: &str,
    url: &str,
) -> Result<(EdgeNodeRow, String), sqlx::Error> {
    let mut tx = pool.begin().await?;
    let mut stored = upsert_node(&mut *tx, node, "online").await?;
    let peer_id = match stored.peer_id.clone() {
        Some(peer_id) => {
            sqlx::query(
                "UPDATE a2a.peers SET name = $2, url = $3, status = 'online',
                        last_seen = now(), updated_at = now()
                 WHERE id = $1",
            )
            .bind(&peer_id)
            .bind(name)
            .bind(url)
            .execute(&mut *tx)
            .await?;
            peer_id
        }
        None => {
            let peer_id = uuid::Uuid::now_v7().to_string();
            sqlx::query(
                "INSERT INTO a2a.peers (id, name, url, trust_level, status)
                 VALUES ($1, $2, $3, 'untrusted', 'online')",
            )
            .bind(&peer_id)
            .bind(name)
            .bind(url)
            .execute(&mut *tx)
            .await?;
            sqlx::query("UPDATE edge.nodes SET peer_id = $2 WHERE id = $1")
                .bind(&stored.id)
                .bind(&peer_id)
                .execute(&mut *tx)
                .await?;
            stored.peer_id = Some(peer_id.clone());
            peer_id
        }
    };
    tx.commit().await?;
    Ok((stored, peer_id))
}

pub async fn get_node(pool: &PgPool, id: &str) -> Result<Option<EdgeNodeRow>, sqlx::Error> {
    sqlx::query_as::<_, EdgeNodeRow>("SELECT * FROM edge.nodes WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

/// What a node may report with its heartbeat; what it leaves out stays.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Heartbeat {
    pub bandwidth_mbps: Option<i32>,
    pub latency_ms: Option<i32>,
    pub current_version: Option<String>,
}

pub async fn update_node_heartbeat(
    pool: &PgPool,
    id: &str,
    beat: &Heartbeat,
) -> Result<Option<EdgeNodeRow>, sqlx::Error> {
    sqlx::query_as::<_, EdgeNodeRow>(
        "UPDATE edge.nodes SET last_heartbeat = now(), updated_at = now(),
            status = CASE WHEN status = 'decommissioned' THEN status ELSE 'online' END,
            bandwidth_mbps = COALESCE($2, bandwidth_mbps),
            latency_ms = COALESCE($3, latency_ms),
            current_version = COALESCE($4, current_version)
         WHERE id = $1 RETURNING *",
    )
    .bind(id)
    .bind(beat.bandwidth_mbps)
    .bind(beat.latency_ms)
    .bind(beat.current_version.as_deref())
    .fetch_optional(pool)
    .await
}

pub async fn update_node_status(
    pool: &PgPool,
    id: &str,
    status: &str,
) -> Result<Option<EdgeNodeRow>, sqlx::Error> {
    sqlx::query_as::<_, EdgeNodeRow>(
        "UPDATE edge.nodes SET status = $2, updated_at = now() WHERE id = $1 RETURNING *",
    )
    .bind(id)
    .bind(status)
    .fetch_optional(pool)
    .await
}

/// What a task needs of the node it runs on.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskRequirements {
    pub min_memory_mb: Option<i32>,
    pub min_cores: Option<i32>,
    #[serde(default)]
    pub needs_gpu: bool,
    pub arch: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    pub max_latency_ms: Option<i32>,
}

/// The online node that fits best: more memory, more cores, a GPU, lower
/// latency, more bandwidth.
pub async fn find_best_node(
    pool: &PgPool,
    needs: &TaskRequirements,
) -> Result<Option<EdgeNodeRow>, sqlx::Error> {
    sqlx::query_as::<_, EdgeNodeRow>(
        "SELECT * FROM edge.nodes
         WHERE status = 'online'
           AND ($1::int IS NULL OR total_memory_mb >= $1)
           AND ($2::int IS NULL OR cpu_cores >= $2)
           AND (NOT $3 OR has_gpu)
           AND ($4::text IS NULL OR arch = $4)
           AND tags @> $5
           AND ($6::int IS NULL OR latency_ms IS NULL OR latency_ms <= $6)
         ORDER BY total_memory_mb * 0.001 + cpu_cores * 10
            + CASE WHEN has_gpu THEN 100 ELSE 0 END
            - COALESCE(latency_ms, 50) * 0.1
            + COALESCE(bandwidth_mbps, 100) * 0.01 DESC, id
         LIMIT 1",
    )
    .bind(needs.min_memory_mb)
    .bind(needs.min_cores)
    .bind(needs.needs_gpu)
    .bind(needs.arch.as_deref())
    .bind(&needs.tags)
    .bind(needs.max_latency_ms)
    .fetch_optional(pool)
    .await
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct EdgeDeploymentRow {
    pub id: String,
    pub node_id: String,
    pub task_type: String,
    pub config_json: serde_json::Value,
    pub status: String,
    pub error_message: Option<String>,
    pub created_at: DateTime<Utc>,
    pub started_at: Option<DateTime<Utc>>,
    pub stopped_at: Option<DateTime<Utc>>,
}

/// Every deployment, or those of one node, newest first.
pub async fn list_deployments(
    pool: &PgPool,
    node_id: Option<&str>,
) -> Result<Vec<EdgeDeploymentRow>, sqlx::Error> {
    sqlx::query_as::<_, EdgeDeploymentRow>(
        "SELECT * FROM edge.deployments WHERE $1::text IS NULL OR node_id = $1
         ORDER BY created_at DESC",
    )
    .bind(node_id)
    .fetch_all(pool)
    .await
}

pub async fn get_deployment(
    pool: &PgPool,
    id: &str,
) -> Result<Option<EdgeDeploymentRow>, sqlx::Error> {
    sqlx::query_as::<_, EdgeDeploymentRow>("SELECT * FROM edge.deployments WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}
