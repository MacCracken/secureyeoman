//! Video streaming WebSocket — real-time video frame relay.
//!
//! GET /ws/video/{sessionId} — WebSocket upgrade with JWT auth via Sec-WebSocket-Protocol
//! (see `ws_auth`); requires `capture.screen:capture`.
//!
//! Protocol:
//!   Server → Client: { "type": "session_started", "session": {...} }
//!   Server → Client: { "type": "frame", "frame": <base64|binary> }
//!   Server → Client: { "type": "session_stopped" }
//!
//! Frames are broadcast from the video capture source to all subscribed clients.

use axum::Router;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use tokio::sync::broadcast;
use tracing::debug;

use crate::auth::principal::access_lost;
use crate::routes::ws_auth;
use crate::routes::ws_conn::{self, Connection};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new().route("/ws/video/{sessionId}", get(ws_video_upgrade))
}

async fn ws_video_upgrade(
    State(state): State<AppState>,
    Path(session_id): Path<String>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let principal = match ws_auth::authenticate(&state, &headers).await {
        Ok(p) => p,
        Err(reason) => {
            return ws_auth::refuse(ws, &headers, ws_auth::CLOSE_UNAUTHENTICATED, reason);
        }
    };
    // Watching a capture stream takes what viewing a stream session over
    // REST takes (`GET /api/v1/video/stream/{id}`).
    if !principal.auth.can("capture.screen", "capture") {
        return ws_auth::refuse(
            ws,
            &headers,
            ws_auth::CLOSE_FORBIDDEN,
            "Insufficient permissions",
        );
    }
    let Some(slot) = ws_conn::admit(&principal.auth.user_id) else {
        return ws_auth::refuse(
            ws,
            &headers,
            ws_conn::CLOSE_TRY_AGAIN,
            "Too many connections",
        );
    };

    // Video streaming security check — delegated to config flags.
    // During migration, the actual VideoStreamManager lives in TS.
    // This route accepts the WebSocket and relays frames from the
    // bridge broadcast channel (video frames published via event bridge).

    let rx = state.bridge_subscribe();
    let ended = access_lost(state, principal.auth);

    // Clients only send control messages; frames are large but bounded.
    ws.protocols([principal.protocol])
        .max_message_size(64 * 1024)
        .max_frame_size(64 * 1024)
        .max_write_buffer_size(16 * 1024 * 1024)
        .on_upgrade(move |socket| {
            handle_video_client(Connection::new(socket, slot, ended), session_id, rx)
        })
        .into_response()
}

async fn handle_video_client(
    mut conn: Connection<WebSocket>,
    session_id: String,
    mut rx: broadcast::Receiver<crate::state::BridgeEvent>,
) {
    let client_id = uuid::Uuid::now_v7().to_string();

    debug!(client_id = %client_id, session_id = %session_id, "Video stream client connected");

    // Send initial session state
    let init = serde_json::json!({
        "type": "session_started",
        "session": { "id": session_id },
    });
    if !conn.send(Message::Text(init.to_string().into())).await {
        return;
    }

    // Filter channel prefix for this session's video frames
    let frame_channel = format!("video:{session_id}");

    loop {
        tokio::select! {
            // Client messages (control: close only)
            msg = conn.recv() => {
                if msg.is_none() {
                    break;
                }
            }
            // Video frames from broadcast channel
            event = rx.recv() => {
                match event {
                    Ok(evt) if evt.event == frame_channel => {
                        if !conn.send(Message::Text(evt.data.into())).await {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                    _ => {} // Different channel or lagged
                }
            }
        }
    }

    debug!(client_id = %client_id, session_id = %session_id, "Video stream client disconnected");
}
