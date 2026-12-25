//! A2A routes — the agent-to-agent peer registry and message history (TS
//! `a2a-routes.ts`). sy-core has no A2A transport: it neither delegates to
//! peers nor accepts work from them, and says so.

use std::net::SocketAddr;
use std::time::Duration;

use axum::extract::{ConnectInfo, Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Extension, Json, Router};
use serde::Deserialize;

use crate::auth::middleware::AuthContext;
use crate::db::a2a::{self, Capability, NewPeer};
use crate::db::edge::{self, NewNode};
use crate::routes::respond::{bad_request, db_unavailable, error, internal_error, not_implemented};
use crate::routes::{Page, audit_action};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/a2a/peers", get(list_peers).post(add_peer))
        .route("/api/v1/a2a/peers/local", post(register_edge_node))
        .route("/api/v1/a2a/peers/{id}", get(get_peer).delete(remove_peer))
        .route("/api/v1/a2a/peers/{id}/trust", put(update_trust))
        .route("/api/v1/a2a/messages", get(list_messages))
        .route("/api/v1/a2a/capabilities", get(capabilities))
        .route("/api/v1/a2a/config", get(get_config))
        .route("/api/v1/a2a/delegate", post(delegate))
        .route("/api/v1/a2a/discover", post(discover))
}

const TRUST_LEVELS: &[&str] = &["untrusted", "verified", "trusted"];

fn not_found() -> Response {
    error(StatusCode::NOT_FOUND, "Peer not found")
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PeerQuery {
    status: Option<String>,
    trust_level: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

/// GET /api/v1/a2a/peers — most recently seen first; `{ peers, total }`.
async fn list_peers(State(state): State<AppState>, Query(q): Query<PeerQuery>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let page = Page {
        limit: q.limit,
        offset: q.offset,
    };
    match a2a::list_peers(
        pool,
        q.status.as_deref(),
        q.trust_level.as_deref(),
        page.limit(20),
        page.offset(),
    )
    .await
    {
        Ok((peers, total)) => {
            Json(serde_json::json!({ "peers": peers, "total": total })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

/// `{ peer }` with `status`, or 404.
async fn respond_with(pool: &sqlx::PgPool, id: &str, status: StatusCode) -> Response {
    match a2a::get_peer(pool, id).await {
        Ok(Some(peer)) => (status, Json(serde_json::json!({ "peer": peer }))).into_response(),
        Ok(None) => not_found(),
        Err(e) => internal_error(e),
    }
}

async fn get_peer(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    respond_with(pool, &id, StatusCode::OK).await
}

/// How long a new peer may take to describe itself, and how much it may say.
const DESCRIBE_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_DESCRIPTION_BYTES: usize = 256 * 1024;

/// What an A2A agent says about itself at `/.well-known/a2a-agent`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentDescription {
    id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    public_key: String,
    #[serde(default)]
    capabilities: Vec<Capability>,
}

/// Ask the agent at `url` to describe itself; `None` when it does not.
async fn describe(url: &str) -> Option<AgentDescription> {
    let mut response = crate::net::public_client()?
        .get(format!(
            "{}/.well-known/a2a-agent",
            url.trim_end_matches('/')
        ))
        .timeout(DESCRIBE_TIMEOUT)
        .send()
        .await
        .ok()
        .filter(|r| r.status().is_success())?;
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if body.len() + chunk.len() > MAX_DESCRIPTION_BYTES {
            return None;
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice::<AgentDescription>(&body)
        .ok()
        .filter(|agent| crate::net::is_safe_path_segment(&agent.id))
}

/// The peer to register for `url`: as the agent describes itself, or a stub
/// of unknown status when it does not answer.
fn new_peer(url: &str, name: Option<&str>, agent: Option<AgentDescription>) -> NewPeer {
    match agent {
        Some(agent) => NewPeer {
            name: name
                .or(Some(agent.name.as_str()).filter(|n| !n.is_empty()))
                .unwrap_or(url)
                .to_string(),
            url: url.to_string(),
            public_key: agent.public_key,
            status: "online",
            capabilities: agent.capabilities,
            id: agent.id,
        },
        None => NewPeer {
            id: uuid::Uuid::now_v7().to_string(),
            name: name.unwrap_or(url).to_string(),
            url: url.to_string(),
            public_key: String::new(),
            status: "unknown",
            capabilities: Vec::new(),
        },
    }
}

#[derive(Deserialize)]
struct AddPeer {
    #[serde(default)]
    url: String,
    name: Option<String>,
}

/// POST /api/v1/a2a/peers — register an agent, untrusted; 201 `{ peer }`.
async fn add_peer(
    State(state): State<AppState>,
    auth: Option<Extension<AuthContext>>,
    Json(body): Json<AddPeer>,
) -> Response {
    let url = body.url.trim();
    if !crate::net::is_public_http_url(url) {
        return error(
            StatusCode::BAD_REQUEST,
            "url must be an http(s) URL that does not point to a private or loopback address",
        );
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let name = body
        .name
        .as_deref()
        .map(str::trim)
        .filter(|n| !n.is_empty());
    let peer = new_peer(url, name, describe(url).await);
    match a2a::add_peer(pool, &peer).await {
        Ok(()) => {
            audit_action(
                &state,
                auth,
                "a2a_peer_added",
                "A2A peer added",
                serde_json::json!({ "peerId": peer.id, "peerName": peer.name, "url": peer.url }),
            );
            respond_with(pool, &peer.id, StatusCode::CREATED).await
        }
        Err(sqlx::Error::Database(db)) if db.is_unique_violation() => error(
            StatusCode::CONFLICT,
            "A peer with this agent id is already registered",
        ),
        Err(e) => internal_error(e),
    }
}

/// How `sy-edge` announces itself to its parent.
#[derive(Deserialize)]
struct EdgeAnnouncement {
    #[serde(default)]
    url: String,
    #[serde(default)]
    name: String,
    capabilities: Option<NewNode>,
    version: Option<String>,
}

/// The address to reach a node at. A node that listens on every interface
/// announces that (`0.0.0.0`), so it gets the address it called from.
fn node_url(announced: &str, caller: &str) -> Option<String> {
    let mut url = reqwest::Url::parse(announced).ok()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    let host = url.host_str()?.trim_matches(['[', ']']);
    if host
        .parse::<std::net::IpAddr>()
        .is_ok_and(|ip| ip.is_unspecified())
    {
        url.set_ip_host(caller.parse().ok()?).ok()?;
    }
    Some(url.as_str().trim_end_matches('/').to_string())
}

/// POST /api/v1/a2a/peers/local — an edge node registers itself, in the fleet
/// and as an untrusted peer; 201 `{ peer, node }`, where `node.id` is the one
/// its heartbeats name. The TS gateway took only localhost URLs here, which no
/// remote node has.
async fn register_edge_node(
    State(state): State<AppState>,
    auth: Option<Extension<AuthContext>>,
    // Absent when the router is driven without `ConnectInfo` (tests).
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    Json(body): Json<EdgeAnnouncement>,
) -> Response {
    let caller = crate::middleware::client_ip::client_ip_from(
        peer.map(|Extension(ConnectInfo(addr))| addr),
        &headers,
        state.trusted_proxies(),
    );
    let Some(url) = node_url(&body.url, &caller) else {
        return bad_request("url must be the http(s) address the node listens on");
    };
    let Some(node) = body.capabilities else {
        return bad_request("capabilities must describe the node; add other agents as peers");
    };
    let node = NewNode {
        current_version: body.version,
        // Which peer a node is, this server decides.
        peer_id: None,
        ..node
    };
    let node = match super::edge::checked(node) {
        Ok(node) => node,
        Err(why) => return bad_request(why),
    };
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let name = Some(body.name.trim())
        .filter(|n| !n.is_empty())
        .unwrap_or(&node.hostname);
    match edge::register_self(pool, &node, name, &url).await {
        Ok((stored, peer_id)) => {
            audit_action(
                &state,
                auth,
                "edge_node_registered",
                "Edge node registered itself",
                serde_json::json!({ "nodeId": node.node_id, "peerId": peer_id, "url": url }),
            );
            match a2a::get_peer(pool, &peer_id).await {
                Ok(peer) => (
                    StatusCode::CREATED,
                    Json(serde_json::json!({ "peer": peer, "node": stored })),
                )
                    .into_response(),
                Err(e) => internal_error(e),
            }
        }
        Err(e) => internal_error(e),
    }
}

async fn remove_peer(
    State(state): State<AppState>,
    auth: Option<Extension<AuthContext>>,
    Path(id): Path<String>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match a2a::remove_peer(pool, &id).await {
        Ok(true) => {
            audit_action(
                &state,
                auth,
                "a2a_peer_removed",
                "A2A peer removed",
                serde_json::json!({ "peerId": id }),
            );
            StatusCode::NO_CONTENT.into_response()
        }
        Ok(false) => not_found(),
        Err(e) => internal_error(e),
    }
}

/// The dashboard and the CLI send `level`; the TS route read `trustLevel`.
#[derive(Deserialize)]
struct TrustBody {
    #[serde(alias = "trustLevel", default)]
    level: String,
}

/// PUT /api/v1/a2a/peers/{id}/trust — `{ peer }`.
async fn update_trust(
    State(state): State<AppState>,
    auth: Option<Extension<AuthContext>>,
    Path(id): Path<String>,
    Json(body): Json<TrustBody>,
) -> Response {
    if !TRUST_LEVELS.contains(&body.level.as_str()) {
        return error(
            StatusCode::BAD_REQUEST,
            format!("level must be one of: {}", TRUST_LEVELS.join(", ")),
        );
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match a2a::update_trust(pool, &id, &body.level).await {
        Ok(true) => {
            audit_action(
                &state,
                auth,
                "a2a_trust_updated",
                "A2A peer trust level changed",
                serde_json::json!({ "peerId": id, "trustLevel": body.level }),
            );
            respond_with(pool, &id, StatusCode::OK).await
        }
        Ok(false) => not_found(),
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MessageQuery {
    peer_id: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

/// GET /api/v1/a2a/messages — newest first; `{ messages, total }`.
async fn list_messages(State(state): State<AppState>, Query(q): Query<MessageQuery>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let page = Page {
        limit: q.limit,
        offset: q.offset,
    };
    match a2a::list_messages(pool, q.peer_id.as_deref(), page.limit(20), page.offset()).await {
        Ok((messages, total)) => {
            Json(serde_json::json!({ "messages": messages, "total": total })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/a2a/capabilities — what this server does for its peers:
/// nothing, as it accepts no A2A messages.
async fn capabilities() -> Response {
    Json(serde_json::json!({ "capabilities": [] })).into_response()
}

/// GET /api/v1/a2a/config — `{ config }`.
async fn get_config() -> Response {
    Json(serde_json::json!({
        "config": { "enabled": false, "discoveryMethod": "manual", "trustedPeers": [] },
    }))
    .into_response()
}

async fn delegate() -> Response {
    not_implemented("Tasks cannot be delegated: this server has no A2A transport")
}

async fn discover() -> Response {
    not_implemented("Peers cannot be discovered on the network yet; add them by URL")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Serve `description` as an agent on a free local port.
    async fn agent(description: String) -> String {
        let app = Router::new().route(
            "/.well-known/a2a-agent",
            get(move || async move { description }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        url
    }

    #[test]
    fn a_node_that_listens_everywhere_is_reached_where_it_called_from() {
        for (announced, caller, url) in [
            (
                "http://0.0.0.0:18891",
                "192.168.1.7",
                Some("http://192.168.1.7:18891"),
            ),
            (
                "http://[::]:18891",
                "fd00::7",
                Some("http://[fd00::7]:18891"),
            ),
            (
                "https://edge.lan:18891",
                "192.168.1.7",
                Some("https://edge.lan:18891"),
            ),
            ("http://0.0.0.0:18891", "unknown", None),
            ("ftp://10.0.0.1", "192.168.1.7", None),
            ("", "192.168.1.7", None),
        ] {
            assert_eq!(node_url(announced, caller).as_deref(), url, "{announced}");
        }
    }

    #[tokio::test]
    async fn an_agent_that_answers_is_registered_as_it_describes_itself() {
        let url = agent(
            r#"{"id":"agent-7","name":"Seven","publicKey":"pk","capabilities":[{"name":"chat"}]}"#
                .to_string(),
        )
        .await;
        let peer = new_peer(&url, None, describe(&url).await);
        assert_eq!(peer.id, "agent-7");
        assert_eq!(peer.name, "Seven");
        assert_eq!(peer.public_key, "pk");
        assert_eq!(peer.status, "online");
        assert_eq!(peer.capabilities[0].name, "chat");
        let named = new_peer(&url, Some("Mine"), describe(&url).await);
        assert_eq!(named.name, "Mine");
    }

    #[tokio::test]
    async fn an_unusable_description_leaves_a_stub() {
        for description in [
            "not json".to_string(),
            r#"{"id":"../peers"}"#.to_string(),
            format!(
                r#"{{"id":"a","name":"{}"}}"#,
                "x".repeat(MAX_DESCRIPTION_BYTES)
            ),
        ] {
            let url = agent(description).await;
            let peer = new_peer(&url, None, describe(&url).await);
            assert_eq!((peer.status, &peer.name), ("unknown", &url));
        }
    }
}
