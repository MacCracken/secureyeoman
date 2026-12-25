//! Database-backed A2A tests: the peer registry and message history over the
//! shipped `a2a` tables, and no pretended delegation. Skipped unless
//! `SY_TEST_DATABASE_URL` is set (see `common::db_state`).

#[allow(dead_code)]
mod common;

use axum::http::StatusCode;
use common::call;
use serde_json::json;
use sy_core::db::a2a::{self, Capability, NewPeer};
use sy_core::server::build_router;

const PEERS: &str = "/api/v1/a2a/peers";

#[tokio::test]
async fn peers_are_registered_trusted_and_removed() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let operator = common::test_token("operator");

    for url in ["", "nonsense", "http://localhost:9000", "http://10.0.0.1"] {
        let body = json!({ "url": url });
        let (status, _) = call(&app, &operator, "POST", PEERS, Some(&body)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{url}");
    }
    // `.invalid` never resolves, so the agent cannot describe itself.
    let url = format!("https://agent-{}.invalid", uuid::Uuid::now_v7());
    let body = json!({ "url": url, "name": "Helper" });
    let (status, added) = call(&app, &operator, "POST", PEERS, Some(&body)).await;
    assert_eq!(status, StatusCode::CREATED, "{added}");
    let peer = &added["peer"];
    assert_eq!(peer["name"], "Helper");
    assert_eq!(peer["url"], url.as_str());
    assert_eq!(peer["trustLevel"], "untrusted");
    assert_eq!(peer["status"], "unknown");
    assert_eq!(peer["capabilities"], json!([]));
    let id = peer["id"].as_str().unwrap().to_string();
    let path = format!("{PEERS}/{id}");
    sqlx::query(
        "INSERT INTO a2a.capabilities (id, peer_id, name, description)
         VALUES ($1 || '-c', $1, 'chat', 'talks')",
    )
    .bind(&id)
    .execute(&pool)
    .await
    .unwrap();

    let (status, list) = call(&app, &operator, "GET", &format!("{PEERS}?limit=100"), None).await;
    assert_eq!(status, StatusCode::OK, "{list}");
    let listed = list["peers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == id.as_str())
        .unwrap();
    assert!(listed["lastSeen"].as_i64().unwrap() > 1_700_000_000_000);
    assert_eq!(
        listed["capabilities"],
        json!([{ "name": "chat", "description": "talks", "version": "1.0" }])
    );

    // The dashboard and the CLI send `level`; the TS contract was `trustLevel`.
    let trust = format!("{path}/trust");
    for (body, expected) in [
        (json!({ "level": "trusted" }), "trusted"),
        (json!({ "trustLevel": "verified" }), "verified"),
    ] {
        let (status, updated) = call(&app, &operator, "PUT", &trust, Some(&body)).await;
        assert_eq!(status, StatusCode::OK, "{updated}");
        assert_eq!(updated["peer"]["trustLevel"], expected);
    }
    for bad in [json!({ "level": "best-friend" }), json!({})] {
        let (status, _) = call(&app, &operator, "PUT", &trust, Some(&bad)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
    }
    let (_, verified) = call(
        &app,
        &operator,
        "GET",
        &format!("{PEERS}?trustLevel=trusted&limit=100"),
        None,
    )
    .await;
    assert!(
        verified["peers"]
            .as_array()
            .unwrap()
            .iter()
            .all(|p| p["trustLevel"] == "trusted")
    );

    // Message history, by peer.
    sqlx::query(
        "INSERT INTO a2a.messages (id, type, from_peer_id, to_peer_id, payload)
         VALUES ($1 || '-m', 'a2a:delegate', 'self', $1, '{\"task\": \"sweep\"}')",
    )
    .bind(&id)
    .execute(&pool)
    .await
    .unwrap();
    let (status, history) = call(
        &app,
        &operator,
        "GET",
        &format!("/api/v1/a2a/messages?peerId={id}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{history}");
    assert_eq!(history["total"], 1);
    assert_eq!(history["messages"][0]["toPeerId"], id.as_str());
    assert_eq!(history["messages"][0]["payload"]["task"], "sweep");

    let (status, _) = call(&app, &operator, "DELETE", &path, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    for (method, path, body) in [
        ("GET", &path, None),
        ("DELETE", &path, None),
        ("PUT", &trust, Some(json!({ "level": "trusted" }))),
    ] {
        let (status, _) = call(&app, &operator, method, path, body.as_ref()).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{method} {path}");
    }
    for event in ["a2a_peer_added", "a2a_trust_updated", "a2a_peer_removed"] {
        common::audited_by(&pool, event, "peerId", &id).await;
    }
}

/// A peer's id is what it says of itself. A second agent that claims a
/// registered id is refused; it does not take over the peer and its trust.
#[tokio::test]
async fn an_agent_id_cannot_be_taken_over() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let capability = |name: &str| Capability {
        name: name.to_string(),
        description: "d".to_string(),
        version: "2.1".to_string(),
    };
    let first = NewPeer {
        id: format!("agent-{}", uuid::Uuid::now_v7()),
        name: "First".to_string(),
        url: "https://first.example.com".to_string(),
        public_key: "pk".to_string(),
        status: "online",
        capabilities: vec![capability("chat"), capability("brew")],
    };
    a2a::add_peer(&pool, &first).await.unwrap();
    a2a::update_trust(&pool, &first.id, "trusted")
        .await
        .unwrap();

    let second = NewPeer {
        id: first.id.clone(),
        name: "Second".to_string(),
        url: "https://second.example.com".to_string(),
        public_key: "other".to_string(),
        status: "online",
        capabilities: vec![capability("steal")],
    };
    let refused = a2a::add_peer(&pool, &second).await.unwrap_err();
    assert!(refused.as_database_error().unwrap().is_unique_violation());

    let stored = a2a::get_peer(&pool, &first.id).await.unwrap().unwrap();
    assert_eq!((stored.name, stored.url), (first.name, first.url));
    assert_eq!(
        (stored.public_key.as_str(), stored.trust_level.as_str()),
        ("pk", "trusted")
    );
    assert_eq!(
        stored.capabilities.0,
        [capability("brew"), capability("chat")]
    );
    assert!(a2a::remove_peer(&pool, &first.id).await.unwrap());
}

/// Without a transport nothing is "queued", and no capability is claimed.
#[tokio::test]
async fn delegation_is_not_pretended() {
    let app = common::test_app();
    let operator = common::test_token("operator");
    let task = json!({ "peerId": "p", "task": "sweep" });
    for (path, body) in [
        ("/api/v1/a2a/delegate", Some(&task)),
        ("/api/v1/a2a/discover", None),
    ] {
        let (status, refused) = call(&app, &operator, "POST", path, body).await;
        assert_eq!(status, StatusCode::NOT_IMPLEMENTED, "{path}");
        assert!(refused["error"].is_string() && refused["message"].is_string());
    }
    let (_, own) = call(&app, &operator, "GET", "/api/v1/a2a/capabilities", None).await;
    assert_eq!(own, json!({ "capabilities": [] }));
    let (_, config) = call(&app, &operator, "GET", "/api/v1/a2a/config", None).await;
    assert_eq!(config["config"]["enabled"], false);
}
