//! WebSocket metrics route — real-time metrics broadcast to subscribed clients.
//!
//! GET /ws/metrics — WebSocket upgrade with JWT auth via Sec-WebSocket-Protocol
//! (see `ws_auth`); gated channels need their RBAC permission.
//!
//! Protocol:
//!   Client → Server: { "type": "subscribe",   "payload": { "channels": ["metrics", "audit"] } }
//!   Client → Server: { "type": "unsubscribe", "payload": { "channels": ["audit"] } }
//!   Server → Client: { "type": "ack",    "channel": "system", "payload": { "subscribed": [...] } }
//!   Server → Client: { "type": "update", "channel": "metrics", "payload": {...}, "timestamp": N }

use axum::Router;
use axum::extract::State;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::http::HeaderMap;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use std::collections::HashSet;
use tokio::sync::broadcast;
use tracing::{debug, warn};

use crate::auth::principal::access_lost;
use crate::routes::ws_auth::{self, WsPrincipal};
use crate::routes::ws_conn::{self, Connection};
use crate::state::AppState;

/// Channel → required RBAC resource:action, in the resource names the REST
/// RBAC resolves to (`auth::permissions`), so a channel is visible exactly to
/// those who may read its REST twin. As the TS gateway's map, except
/// `video_stream`: TS required `capture:read`, a resource no route or role
/// used, so only admins could subscribe; live frames need what viewing a
/// stream session over REST needs, `capture.screen:capture`.
/// Channels not listed here are open to any authenticated user, except the
/// per-session `video:<id>` frame channels, which `/ws/video` gates.
pub const CHANNEL_PERMISSIONS: &[(&str, &str, &str)] = &[
    ("metrics", "metrics", "read"),
    ("audit", "audit", "read"),
    ("tasks", "tasks", "read"),
    ("security", "security_events", "read"),
    ("proactive", "proactive", "read"),
    ("workflows", "workflows", "read"),
    ("soul", "soul", "read"),
    ("group_chat", "integrations", "read"),
    ("notifications", "notifications", "read"),
    ("video_stream", "capture.screen", "capture"),
];

/// Largest client message (subscribe/unsubscribe requests are tiny).
const MAX_MESSAGE_BYTES: usize = 64 * 1024;
/// Bytes buffered in a client's socket.
const MAX_QUEUED_BYTES: usize = 1024 * 1024;
/// Channels one client may hold, and the longest channel name accepted.
const MAX_SUBSCRIPTIONS: usize = 64;
const MAX_CHANNEL_NAME: usize = 128;

fn channel_permission(channel: &str) -> Option<(&'static str, &'static str)> {
    if channel.starts_with("video:") {
        return Some(("capture.screen", "capture"));
    }
    CHANNEL_PERMISSIONS
        .iter()
        .find(|(ch, _, _)| *ch == channel)
        .map(|(_, resource, action)| (*resource, *action))
}

/// Whether `principal` may subscribe to `channel`.
fn may_subscribe(principal: &WsPrincipal, channel: &str) -> bool {
    channel_permission(channel)
        .is_none_or(|(resource, action)| principal.auth.can(resource, action))
}

pub fn router() -> Router<AppState> {
    Router::new().route("/ws/metrics", get(ws_metrics_upgrade))
}

/// GET /ws/metrics — WebSocket upgrade handler.
async fn ws_metrics_upgrade(
    State(state): State<AppState>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let principal = match ws_auth::authenticate(&state, &headers).await {
        Ok(p) => p,
        Err(reason) => {
            return ws_auth::refuse(ws, &headers, ws_auth::CLOSE_UNAUTHENTICATED, reason);
        }
    };

    let Some(slot) = ws_conn::admit(&principal.auth.user_id) else {
        return ws_auth::refuse(
            ws,
            &headers,
            ws_conn::CLOSE_TRY_AGAIN,
            "Too many connections",
        );
    };

    // Subscribe to the metrics broadcast channel
    let rx = state.bridge_subscribe();
    let ended = access_lost(state, principal.auth.clone());

    ws.protocols([principal.protocol.clone()])
        .max_message_size(MAX_MESSAGE_BYTES)
        .max_frame_size(MAX_MESSAGE_BYTES)
        .max_write_buffer_size(MAX_QUEUED_BYTES)
        .on_upgrade(move |socket| {
            handle_ws_client(Connection::new(socket, slot, ended), principal, rx)
        })
        .into_response()
}

/// Handle a connected WebSocket client.
async fn handle_ws_client(
    mut conn: Connection<WebSocket>,
    principal: WsPrincipal,
    mut rx: broadcast::Receiver<crate::state::BridgeEvent>,
) {
    let client_id = uuid::Uuid::now_v7().to_string();
    let mut subscribed_channels: HashSet<String> = HashSet::new();

    debug!(client_id = %client_id, role = %principal.auth.role, "WebSocket client connected");

    loop {
        tokio::select! {
            // Incoming messages from client
            msg = conn.recv() => {
                match msg {
                    Some(Message::Text(text)) => {
                        if let Ok(data) = serde_json::from_str::<serde_json::Value>(&text) {
                            let msg_type = data.get("type").and_then(|v| v.as_str()).unwrap_or("");
                            let channels: Vec<String> = data
                                .get("payload")
                                .and_then(|p| p.get("channels"))
                                .and_then(|c| serde_json::from_value(c.clone()).ok())
                                .unwrap_or_default();

                            match msg_type {
                                "subscribe" => {
                                    let mut accepted = Vec::new();
                                    for ch in channels.iter().take(50) {
                                        // Gated channels need their RBAC permission;
                                        // refused ones are simply left out of the ack,
                                        // as are names past the per-client bounds.
                                        if ch.len() > MAX_CHANNEL_NAME
                                            || (subscribed_channels.len() >= MAX_SUBSCRIPTIONS
                                                && !subscribed_channels.contains(ch))
                                            || !may_subscribe(&principal, ch)
                                        {
                                            continue;
                                        }
                                        subscribed_channels.insert(ch.clone());
                                        accepted.push(ch.as_str());
                                    }
                                    let ack = serde_json::json!({
                                        "type": "ack",
                                        "channel": "system",
                                        "payload": { "subscribed": accepted },
                                        "timestamp": now_ms(),
                                        "sequence": 0,
                                    });
                                    if !conn.send(Message::Text(ack.to_string().into())).await {
                                        break;
                                    }
                                }
                                "unsubscribe" => {
                                    let mut removed = Vec::new();
                                    for ch in &channels {
                                        if subscribed_channels.remove(ch) {
                                            removed.push(ch.as_str());
                                        }
                                    }
                                    let ack = serde_json::json!({
                                        "type": "ack",
                                        "channel": "system",
                                        "payload": { "unsubscribed": removed },
                                        "timestamp": now_ms(),
                                        "sequence": 0,
                                    });
                                    if !conn.send(Message::Text(ack.to_string().into())).await {
                                        break;
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                    None => break,
                    _ => {}
                }
            }
            // Broadcast events from server → subscribed clients
            event = rx.recv() => {
                match event {
                    Ok(evt) if subscribed_channels.contains(&evt.event) => {
                        // The bridge carries JSON text; clients expect the value.
                        let payload = serde_json::from_str(&evt.data)
                            .unwrap_or(serde_json::Value::String(evt.data));
                        let msg = serde_json::json!({
                            "type": "update",
                            "channel": evt.event,
                            "payload": payload,
                            "timestamp": now_ms(),
                            "sequence": now_ms(),
                        });
                        if !conn.send(Message::Text(msg.to_string().into())).await {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(n)) => {
                        warn!(client_id = %client_id, lagged = n, "WebSocket client lagged, skipping events");
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                    _ => {} // Event not in subscribed channels
                }
            }
        }
    }

    debug!(client_id = %client_id, "WebSocket client disconnected");
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::middleware::{AuthContext, AuthMethod};

    fn principal(role: &str) -> WsPrincipal {
        WsPrincipal {
            auth: AuthContext {
                user_id: "u".into(),
                role: role.into(),
                role_grants: vec![],
                base_role: role.into(),
                permissions: vec![],
                auth_method: AuthMethod::Jwt,
                jti: None,
                exp: None,
            },
            protocol: String::new(),
        }
    }

    #[test]
    fn gated_channels_follow_rbac() {
        let viewer = principal("viewer");
        assert!(may_subscribe(&viewer, "tasks"));
        assert!(may_subscribe(&viewer, "excalidraw")); // ungated
        assert!(!may_subscribe(&viewer, "audit"));
        assert!(!may_subscribe(&viewer, "video_stream"));
        let auditor = principal("auditor");
        assert!(may_subscribe(&auditor, "audit"));
        assert!(may_subscribe(&auditor, "security"));
        assert!(may_subscribe(&principal("admin"), "video_stream"));

        // A custom role's grants count, and a token's scope narrows them.
        let mut custom = principal("role_watcher");
        custom.auth.role_grants = vec!["tasks:read".into(), "audit:read".into()];
        custom.auth.permissions = vec!["audit:read".into()];
        assert!(may_subscribe(&custom, "audit"));
        assert!(!may_subscribe(&custom, "tasks"));
        assert!(!may_subscribe(&custom, "security"));
    }

    #[test]
    fn per_session_video_frames_are_gated_like_ws_video() {
        assert!(!may_subscribe(&principal("viewer"), "video:0190a1b2"));
        assert!(!may_subscribe(&principal("operator"), "video:0190a1b2"));
        assert!(may_subscribe(&principal("admin"), "video:0190a1b2"));
    }
}
