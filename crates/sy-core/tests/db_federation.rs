//! Database-backed federation peer tests over `federation.peers`: the
//! dashboard's contract, secrets that never come back, and a health check
//! that really calls the peer. Skipped unless `SY_TEST_DATABASE_URL` is set
//! (see `common::db_state`).

#[allow(dead_code)]
mod common;

use axum::http::{HeaderMap, StatusCode};
use common::call;
use serde_json::{Value, json};
use sy_core::server::build_router;

const PEERS: &str = "/api/v1/federation/peers";

/// A peer that only knows `s3cret`, on a free local port.
async fn peer_server() -> String {
    let app = axum::Router::new().route(
        "/health",
        axum::routing::get(|headers: HeaderMap| async move {
            match headers.get("authorization").map(|v| v.as_bytes()) {
                Some(b"Bearer s3cret") => StatusCode::OK,
                _ => StatusCode::UNAUTHORIZED,
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    url
}

#[tokio::test]
async fn peers_are_added_checked_and_removed() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    let url = format!("https://peer-{}.example.com", uuid::Uuid::now_v7());

    for bad in [
        json!({ "name": "p", "sharedSecret": "s" }),
        json!({ "url": url, "sharedSecret": "s" }),
        json!({ "url": url, "name": "p" }),
        json!({ "url": "http://127.0.0.1:8080", "name": "p", "sharedSecret": "s" }),
        json!({ "url": "http://169.254.169.254/", "name": "p", "sharedSecret": "s" }),
        json!({ "url": "ftp://peer.example.com", "name": "p", "sharedSecret": "s" }),
    ] {
        let (status, _) = call(&app, &admin, "POST", PEERS, Some(&bad)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
    }
    let body = json!({ "url": url, "name": "Branch office", "sharedSecret": "s3cret" });
    let (status, created) = call(&app, &admin, "POST", PEERS, Some(&body)).await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    let peer = &created["peer"];
    assert_eq!(peer["url"], url.as_str());
    assert_eq!(peer["status"], "unknown");
    assert_eq!(peer["lastSeen"], Value::Null);
    assert_eq!(peer["features"]["knowledge"], true);
    assert_eq!(peer["features"]["personalities"], false);
    let (status, _) = call(&app, &admin, "POST", PEERS, Some(&body)).await;
    assert_eq!(status, StatusCode::CONFLICT);

    // The secret is stored encrypted and never returned in any form.
    let id = peer["id"].as_str().unwrap().to_string();
    let (hash, enc): (String, String) = sqlx::query_as(
        "SELECT shared_secret_hash, shared_secret_enc FROM federation.peers WHERE id = $1",
    )
    .bind(&id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(hash, sy_core::crypto::sha256(b"s3cret"));
    assert_ne!(enc, "s3cret");
    let (status, list) = call(&app, &admin, "GET", PEERS, None).await;
    assert_eq!(status, StatusCode::OK, "{list}");
    let listed = |list: &Value| {
        let peers = list["peers"].as_array().unwrap().clone();
        peers.into_iter().find(|p| p["id"] == id.as_str()).unwrap()
    };
    assert_eq!(listed(&list)["name"], "Branch office");
    for text in [list.to_string(), created.to_string()] {
        assert!(!text.contains(&hash) && !text.contains(&enc) && !text.contains("ecret"));
    }

    // Feature flags come bare and merge.
    let path = format!("{PEERS}/{id}");
    let (status, ok) = call(
        &app,
        &admin,
        "PUT",
        &format!("{path}/features"),
        Some(&json!({ "personalities": true })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{ok}");
    assert_eq!(ok["ok"], true);
    let (_, list) = call(&app, &admin, "GET", PEERS, None).await;
    assert_eq!(
        listed(&list)["features"],
        json!({ "knowledge": true, "marketplace": true, "personalities": true })
    );

    // The health check calls the peer with the shared secret. The guard on
    // new peers refuses local addresses, so the test moves the stored one.
    let move_to = async |url: String| {
        sqlx::query("UPDATE federation.peers SET url = $2 WHERE id = $1")
            .bind(&id)
            .bind(url)
            .execute(&pool)
            .await
            .unwrap();
    };
    let health = format!("{path}/health");
    move_to(peer_server().await).await;
    let (status, online) = call(&app, &admin, "POST", &health, None).await;
    assert_eq!(status, StatusCode::OK, "{online}");
    assert_eq!(online, json!({ "status": "online" }));
    let (_, list) = call(&app, &admin, "GET", PEERS, None).await;
    assert_eq!(listed(&list)["status"], "online");
    let seen = listed(&list)["lastSeen"].clone();
    assert!(seen.is_string());

    // Nobody listens on port 1: offline, and last seen when it last was. A
    // url is unique, so one that a failed run left must not match this one.
    move_to(format!("http://127.0.0.1:1/{id}")).await;
    let (_, offline) = call(&app, &admin, "POST", &health, None).await;
    assert_eq!(offline, json!({ "status": "offline" }));
    let (_, list) = call(&app, &admin, "GET", PEERS, None).await;
    assert_eq!(listed(&list)["status"], "offline");
    assert_eq!(listed(&list)["lastSeen"], seen);
    let log: Vec<String> = sqlx::query_scalar(
        "SELECT status FROM federation.sync_log WHERE peer_id = $1 AND type = 'health_check'
         ORDER BY created_at",
    )
    .bind(&id)
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(log, ["success", "error"]);

    let (status, _) = call(&app, &admin, "DELETE", &path, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    for (method, path, body) in [
        ("DELETE", &path, None),
        ("POST", &health, None),
        ("PUT", &format!("{path}/features"), Some(json!({}))),
    ] {
        let (status, _) = call(&app, &admin, method, path, body.as_ref()).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{method} {path}");
    }
}

/// The federated learning tables are read and managed; what needs a trainer
/// or an aggregator is refused instead of stored.
#[tokio::test]
async fn federated_sessions_are_managed_over_the_shipped_tables() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    let id = uuid::Uuid::now_v7().to_string();
    for sql in [
        "INSERT INTO federated.sessions (id, name, model_id, participant_ids, created_at)
         VALUES ($1, 'Night run', 'm1', '[\"p1\"]', 5)",
        "INSERT INTO federated.rounds (id, session_id, round_number, status)
         VALUES ($1 || '-r', $1, 1, 'collecting')",
        "INSERT INTO federated.model_updates (id, participant_id, round_id, training_loss)
         VALUES ($1 || '-u', 'p1', $1 || '-r', 0.5)",
    ] {
        sqlx::query(sql).bind(&id).execute(&pool).await.unwrap();
    }

    let get = async |path: String| {
        let (status, body) = call(&app, &admin, "GET", &path, None).await;
        assert_eq!(status, StatusCode::OK, "{path}: {body}");
        body
    };
    let base = "/api/v1/federated";
    let list = get(format!("{base}/sessions?status=active&limit=100")).await;
    let listed = |list: &Value| {
        let items = list["items"].as_array().unwrap().clone();
        items.into_iter().any(|s| s["id"] == id.as_str())
    };
    assert!(listed(&list));
    let session = get(format!("{base}/sessions/{id}")).await;
    assert_eq!(session["modelId"], "m1");
    assert_eq!(session["participantIds"], json!(["p1"]));
    let rounds = get(format!("{base}/sessions/{id}/rounds")).await;
    assert_eq!(rounds["total"], 1);
    assert_eq!(rounds["items"][0]["roundNumber"], 1);
    let round = get(format!("{base}/rounds/{id}-r")).await;
    assert_eq!(round, rounds["items"][0]);
    let updates = get(format!("{base}/rounds/{id}-r/updates")).await;
    assert_eq!(updates["items"][0]["trainingLoss"], 0.5);

    let post = async |path: String, body: Option<Value>| {
        call(&app, &admin, "POST", &path, body.as_ref()).await
    };
    for (step, expected) in [
        ("resume", StatusCode::CONFLICT),
        ("pause", StatusCode::OK),
        ("resume", StatusCode::OK),
        ("cancel", StatusCode::OK),
        ("pause", StatusCode::CONFLICT),
    ] {
        let (status, body) = post(format!("{base}/sessions/{id}/{step}"), None).await;
        assert_eq!(status, expected, "{step}: {body}");
    }
    let session = get(format!("{base}/sessions/{id}")).await;
    assert_eq!(session["status"], "cancelled");
    let (status, _) = post(format!("{base}/sessions/nobody/pause"), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let participants = format!("{base}/participants");
    let (status, _) = post(participants.clone(), Some(json!({ "name": "n" }))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let body = json!({ "peerId": "peer-1", "name": "Site B", "datasetSize": 10 });
    let (status, added) = post(participants.clone(), Some(body)).await;
    assert_eq!(status, StatusCode::CREATED, "{added}");
    assert_eq!(added["status"], "registered");
    assert_eq!(added["datasetSize"], 10);
    let participant = added["id"].as_str().unwrap();
    let (status, _) = post(format!("{participants}/{participant}/heartbeat"), None).await;
    assert_eq!(status, StatusCode::OK);
    let active = get(format!("{participants}?status=active&limit=100")).await;
    assert!(
        active["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["id"] == participant)
    );
    let (status, _) = post(format!("{participants}/nobody/heartbeat"), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    for path in [
        format!("{base}/sessions"),
        format!("{base}/sessions/{id}/rounds"),
        format!("{base}/rounds/{id}-r/updates"),
        format!("{base}/rounds/{id}-r/aggregate"),
    ] {
        let (status, refused) = post(path.clone(), Some(json!({}))).await;
        assert_eq!(status, StatusCode::NOT_IMPLEMENTED, "{path}");
        assert!(refused["error"].is_string() && refused["message"].is_string());
    }
}
