//! End-to-end WebSocket auth tests over a real socket (the upgrade needs a
//! live connection, so `oneshot` cannot exercise it).

#[allow(dead_code)]
mod common;

use std::time::Duration;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use common::ws::{
    close_code, handshake, protocol, read_frame, send_frame, serve, skip, stays_quiet, until_closed,
};
use sy_core::server::build_router;
use tokio::time::timeout;

#[tokio::test]
async fn the_token_subprotocol_is_echoed_or_browsers_abort_the_handshake() {
    let addr = serve(common::test_state()).await;
    let p = protocol(&common::test_token("viewer"));
    let (head, _stream) = handshake(addr, "/ws/metrics", Some(&p)).await;
    assert!(head.starts_with("http/1.1 101"), "{head}");
    assert!(
        head.contains(&format!("sec-websocket-protocol: {}", p.to_lowercase())),
        "{head}"
    );
}

#[tokio::test]
async fn missing_invalid_and_refresh_tokens_are_refused_with_4401() {
    let addr = serve(common::test_state()).await;
    let refresh = protocol(&common::test_refresh_token_for("u-1", "admin"));
    for offered in [None, Some("token.not-a-jwt"), Some(refresh.as_str())] {
        let (head, mut stream) = handshake(addr, "/ws/metrics", offered).await;
        assert!(head.starts_with("http/1.1 101"), "{head}");
        assert_eq!(close_code(&mut stream).await, 4401, "{offered:?}");
    }
}

#[tokio::test]
async fn a_logged_out_token_is_refused() {
    let state = common::test_state();
    let addr = serve(state.clone()).await;
    let token = common::test_token("admin");
    let (status, _) = common::send(
        build_router(state),
        common::authed_post("/api/v1/auth/logout", &token, "{}"),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    let (_, mut stream) = handshake(addr, "/ws/metrics", Some(&protocol(&token))).await;
    assert_eq!(close_code(&mut stream).await, 4401);
}

#[tokio::test]
async fn logging_out_ends_the_connections_opened_with_the_token() {
    let state = common::test_state();
    let addr = serve(state.clone()).await;
    let token = common::test_token("admin");
    let mut open = Vec::new();
    for path in ["/ws/metrics", "/ws/video/s1"] {
        open.push(handshake(addr, path, Some(&protocol(&token))).await.1);
    }
    let (_, mut other) = handshake(
        addr,
        "/ws/metrics",
        Some(&protocol(&common::test_token("admin"))),
    )
    .await;
    let (status, _) = common::send(
        build_router(state),
        common::authed_post("/api/v1/auth/logout", &token, "{}"),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    skip(31).await;
    for stream in open {
        until_closed(stream).await;
    }
    let (opcode, _) = read_frame(&mut other).await;
    assert_eq!(opcode, 0x9, "expected a ping on the other session");
    assert!(stays_quiet(&mut other).await);
}

#[tokio::test]
async fn video_streams_need_capture_permission() {
    let addr = serve(common::test_state()).await;
    let viewer = protocol(&common::test_token("viewer"));
    let (_, mut stream) = handshake(addr, "/ws/video/s1", Some(&viewer)).await;
    assert_eq!(close_code(&mut stream).await, 4403);

    let admin = protocol(&common::test_token("admin"));
    let (head, mut stream) = handshake(addr, "/ws/video/s1", Some(&admin)).await;
    assert!(head.starts_with("http/1.1 101"), "{head}");
    let (opcode, payload) = read_frame(&mut stream).await;
    assert_eq!(opcode, 0x1, "expected the session_started text frame");
    assert!(String::from_utf8_lossy(&payload).contains("session_started"));
}

/// What becomes of those who are let in is in `db_collab.rs`.
#[tokio::test]
async fn collab_documents_need_write_access_and_a_valid_id() {
    let addr = serve(common::test_state()).await;
    let doc = "/ws/collab/personality:0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
    let refused = async |path: &str, role: &str| {
        let token = protocol(&common::test_token(role));
        let (_, mut stream) = handshake(addr, path, Some(&token)).await;
        close_code(&mut stream).await
    };
    for role in ["viewer", "auditor"] {
        assert_eq!(refused(doc, role).await, 4403, "{role}");
    }
    // As the TS gateway, which knows no other documents either.
    for path in [
        "/ws/collab/workflow:1",
        "/ws/collab/file:src%2Fmain.rs",
        "/ws/collab/file:..%2F..%2Fetc%2Fpasswd",
    ] {
        assert_eq!(refused(path, "admin").await, 4400, "{path}");
    }
    // Nothing could be saved.
    assert_eq!(refused(doc, "operator").await, 1013);
}

#[tokio::test]
async fn plain_http_requests_to_ws_routes_are_not_upgraded() {
    let req = Request::get("/ws/metrics").body(Body::empty()).unwrap();
    let (status, _) = common::send(common::test_app(), req).await;
    assert_ne!(status, StatusCode::SWITCHING_PROTOCOLS);
}

#[tokio::test]
async fn one_principal_cannot_take_every_connection() {
    let addr = serve(common::test_state()).await;
    let hoarder = protocol(&common::test_token_for("hoarder", "viewer"));
    let mut open = Vec::new();
    for _ in 0..128 {
        let (head, stream) = handshake(addr, "/ws/metrics", Some(&hoarder)).await;
        assert!(head.starts_with("http/1.1 101"), "{head}");
        open.push(stream);
    }
    let (_, mut refused) = handshake(addr, "/ws/metrics", Some(&hoarder)).await;
    assert_eq!(close_code(&mut refused).await, 1013);
    // Others still get in.
    let other = protocol(&common::test_token_for("somebody-else", "viewer"));
    let (_, mut stream) = handshake(addr, "/ws/metrics", Some(&other)).await;
    assert!(stays_quiet(&mut stream).await);

    // A closed connection makes room.
    drop(open.pop());
    let admitted = timeout(Duration::from_secs(10), async {
        loop {
            let (_, mut stream) = handshake(addr, "/ws/metrics", Some(&hoarder)).await;
            if stays_quiet(&mut stream).await {
                break;
            }
        }
    })
    .await;
    assert!(admitted.is_ok(), "the place was not given back");
}

/// The notification bell reads `payload.notification.id`: a published event
/// must arrive as JSON, not as a string holding JSON.
#[tokio::test]
async fn updates_carry_their_payload_as_json() {
    let state = common::test_state();
    let addr = serve(state.clone()).await;
    let token = common::test_token("admin");
    let (_, mut stream) = handshake(addr, "/ws/metrics", Some(&protocol(&token))).await;
    let subscribe = br#"{"type":"subscribe","payload":{"channels":["notifications"]}}"#;
    send_frame(&mut stream, 0x1, subscribe).await.unwrap();
    let (_, ack) = read_frame(&mut stream).await;
    assert_eq!(
        common::json(&ack)["payload"]["subscribed"][0],
        "notifications"
    );

    let event = r#"{"event":"notifications","data":{"notification":{"id":"n1"}}}"#;
    let publish = common::authed_post("/api/v1/events/bridge/publish", &token, event);
    let (status, _) = common::send(build_router(state), publish).await;
    assert_eq!(status, StatusCode::OK);
    let (_, update) = read_frame(&mut stream).await;
    let update = common::json(&update);
    assert_eq!(update["channel"], "notifications");
    assert_eq!(update["payload"]["notification"]["id"], "n1");
}
