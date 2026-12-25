//! Database-backed edge fleet tests: how `sy-edge` registers with its parent,
//! and the node registry over the shipped `edge` tables. Skipped unless
//! `SY_TEST_DATABASE_URL` is set (see `common::db_state`).

#[allow(dead_code)]
mod common;

use std::net::SocketAddr;

use axum::Router;
use axum::extract::ConnectInfo;
use axum::http::StatusCode;
use common::{authed_request, call, send, test_token, test_token_scoped};
use serde_json::{Value, json};
use sy_core::server::build_router;

const NODES: &str = "/api/v1/edge/nodes";

fn unique(prefix: &str) -> String {
    format!("{prefix}-{}", uuid::Uuid::now_v7())
}

/// What `sy-edge` posts at start, from `caller`.
async fn announce(app: &Router, token: &str, caller: &str, body: &Value) -> (StatusCode, Value) {
    let path = "/api/v1/a2a/peers/local";
    let mut request = authed_request("POST", path, token, Some(&body.to_string()));
    let caller: SocketAddr = caller.parse().unwrap();
    request.extensions_mut().insert(ConnectInfo(caller));
    let (status, body) = send(app.clone(), request).await;
    (status, common::json(&body))
}

fn announcement(node_id: &str) -> Value {
    json!({
        "url": "http://0.0.0.0:18891",
        "name": "kitchen-pi",
        "mode": "edge",
        "version": "0.5.5",
        "capabilities": {
            "nodeId": node_id, "hostname": "kitchen-pi", "arch": "aarch64", "platform": "linux",
            "totalMemoryMb": 7800, "cpuCores": 4, "hasGpu": false, "hasTpu": false,
            "hasAccelerator": false, "tags": ["arm64", "multi-core"],
        },
    })
}

#[tokio::test]
async fn a_node_registers_itself_and_keeps_its_peer() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let app = build_router(state);
    let edge = test_token_scoped("operator", &["agents:write"]);
    let admin = test_token("admin");
    let node_id = unique("node");
    let body = announcement(&node_id);

    let (status, first) = announce(&app, &edge, "192.168.7.9:51000", &body).await;
    assert_eq!(status, StatusCode::CREATED, "{first}");
    let peer = &first["peer"];
    assert_eq!(peer["name"], "kitchen-pi");
    // Its bind address reaches nothing; the address it called from does.
    assert_eq!(peer["url"], "http://192.168.7.9:18891");
    assert_eq!(peer["trustLevel"], "untrusted");
    let peer_id = peer["id"].as_str().unwrap();

    let list = format!("{NODES}?tags=arm64,%20multi-core&arch=arm64&status=online&limit=100");
    let find = async || {
        let (status, listed) = call(&app, &admin, "GET", &list, None).await;
        assert_eq!(status, StatusCode::OK, "{listed}");
        assert!(listed["total"].as_i64().unwrap() >= 1);
        let nodes = listed["nodes"].as_array().unwrap();
        let mut found = nodes.iter().filter(|n| n["nodeId"] == node_id.as_str());
        let node = found.next().expect("listed").clone();
        assert!(found.next().is_none(), "one row per node");
        node
    };
    let node = find().await;
    assert_eq!(node["peerId"], peer_id);
    assert_eq!(node["totalMemoryMb"], 7800);
    assert_eq!(node["currentVersion"], "0.5.5");
    assert!(node["lastHeartbeat"].is_string());

    // The restart after a move, once an admin has trusted the peer.
    let trust = format!("/api/v1/a2a/peers/{peer_id}/trust");
    let level = json!({ "level": "trusted" });
    call(&app, &admin, "PUT", &trust, Some(&level)).await;
    let (status, again) = announce(&app, &edge, "192.168.7.10:51000", &body).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(again["peer"]["id"], peer_id);
    assert_eq!(again["peer"]["url"], "http://192.168.7.10:18891");
    assert_eq!(again["peer"]["trustLevel"], "trusted");
    assert_eq!(find().await["id"], node["id"]);

    // Its key lets it say that it is alive, under the id it was given, and
    // nothing else about the fleet.
    assert_eq!(first["node"]["id"], node["id"]);
    assert_eq!(first["node"]["peerId"], peer_id);
    let path = format!("{NODES}/{}", node["id"].as_str().unwrap());
    let before = find().await["lastHeartbeat"].clone();
    let beat = json!({ "currentVersion": "0.5.6" });
    let (status, answer) = call(
        &app,
        &edge,
        "POST",
        &format!("{path}/heartbeat"),
        Some(&beat),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    let seen = find().await;
    assert_ne!(seen["lastHeartbeat"], before);
    assert_eq!(seen["currentVersion"], "0.5.6");
    let offline = json!({ "status": "offline" });
    for (method, path, body) in [
        ("GET", path.clone(), None),
        ("PATCH", format!("{path}/status"), Some(&offline)),
        ("POST", format!("{path}/decommission"), None),
    ] {
        let (status, _) = call(&app, &edge, method, &path, body).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{method} {path}");
    }
    let nobody = format!("{NODES}/{}/heartbeat", unique("gone"));
    let (status, _) = call(&app, &edge, "POST", &nobody, Some(&beat)).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Decommissioning outlives a restart of the node.
    let decommission = format!("{path}/decommission");
    let (status, gone) = call(&app, &admin, "POST", &decommission, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(gone["node"]["status"], "decommissioned");
    announce(&app, &edge, "192.168.7.10:51000", &body).await;
    let (_, still) = call(&app, &admin, "GET", &path, None).await;
    assert_eq!(still["node"]["status"], "decommissioned");
}

#[tokio::test]
async fn an_announcement_must_describe_a_node() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let app = build_router(state);
    let operator = test_token("operator");
    let good = announcement("n");
    for (field, bad) in [
        ("url", json!("nonsense")),
        ("capabilities", Value::Null),
        ("capabilities", json!({ "nodeId": "", "hostname": "h" })),
        ("capabilities", json!({ "nodeId": "n" })),
    ] {
        let mut body = good.clone();
        body[field] = bad.clone();
        let (status, answer) = announce(&app, &operator, "10.0.0.5:1", &body).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{field} {bad}: {answer}");
        assert!(answer["error"].is_string());
    }
    let (status, _) = announce(&app, &test_token("viewer"), "10.0.0.5:1", &good).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

/// The MCP edge tools, with an admin's key.
#[tokio::test]
async fn nodes_are_registered_routed_to_and_updated() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = test_token("admin");
    let tag = unique("tag");
    let register = async |name: &str, memory: i32, gpu: bool| {
        let body = json!({
            "nodeId": unique(name), "hostname": name, "totalMemoryMb": memory, "cpuCores": 2,
            "hasGpu": gpu, "tags": [tag], "latencyMs": 20,
        });
        let path = format!("{NODES}/register");
        let (status, answer) = call(&app, &admin, "POST", &path, Some(&body)).await;
        assert_eq!(status, StatusCode::CREATED, "{answer}");
        assert_eq!(answer["node"]["status"], "registered");
        assert_eq!(answer["node"]["arch"], "x64");
        assert_eq!(answer["node"]["currentVersion"], "unknown");
        format!("{NODES}/{}", answer["node"]["id"].as_str().unwrap())
    };
    let small = register("small", 1000, false).await;
    let large = register("large", 64000, true).await;

    let route =
        async |needs: Value| call(&app, &admin, "POST", "/api/v1/edge/route", Some(&needs)).await;
    // Nothing has been heard from either node yet.
    let (status, none) = route(json!({ "tags": [tag] })).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(none["error"], "No suitable edge node found");

    let beat = json!({ "latencyMs": 5, "currentVersion": "0.5.6" });
    for (path, beat) in [(&small, Some(&beat)), (&large, None)] {
        let heartbeat = format!("{path}/heartbeat");
        let (status, answer) = call(&app, &admin, "POST", &heartbeat, beat).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        assert_eq!(answer["node"]["status"], "online");
    }
    let (_, node) = call(&app, &admin, "GET", &small, None).await;
    assert_eq!(node["node"]["latencyMs"], 5);
    assert_eq!(node["node"]["currentVersion"], "0.5.6");

    for (needs, best) in [
        (json!({ "tags": [tag] }), "large"),
        (json!({ "tags": [tag], "maxLatencyMs": 10 }), "small"),
        (json!({ "tags": [tag], "needsGpu": true }), "large"),
    ] {
        let (status, found) = route(needs).await;
        assert_eq!(status, StatusCode::OK, "{found}");
        assert_eq!(found["node"]["hostname"], best);
    }
    let (status, _) = route(json!({ "tags": [tag], "minCores": 64 })).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let status_path = format!("{large}/status");
    let offline = json!({ "status": "offline" });
    let (status, answer) = call(&app, &admin, "PATCH", &status_path, Some(&offline)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(answer["node"]["status"], "offline");
    let bad = json!({ "status": "on fire" });
    let (status, _) = call(&app, &admin, "PATCH", &status_path, Some(&bad)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (_, found) = route(json!({ "tags": [tag] })).await;
    assert_eq!(found["node"]["hostname"], "small");

    // Work and binaries that nothing would carry to the node are refused.
    let small_id = small.rsplit('/').next().unwrap();
    let work = json!({ "nodeId": small_id, "taskType": "inference", "configJson": {} });
    let update = json!({ "toVersion": "0.6.0" });
    for (path, body) in [
        ("/api/v1/edge/deployments".to_string(), work),
        (format!("{small}/update"), update),
    ] {
        let (status, answer) = call(&app, &admin, "POST", &path, Some(&body)).await;
        assert_eq!(status, StatusCode::NOT_IMPLEMENTED, "{answer}");
        assert!(answer["message"].is_string());
    }
    // What the TypeScript gateway recorded is still readable.
    let deployment: String = sqlx::query_scalar(
        "INSERT INTO edge.deployments (node_id, task_type, config_json)
         VALUES ($1, 'monitoring', '{\"every\": 5}') RETURNING id",
    )
    .bind(small_id)
    .fetch_one(&pool)
    .await
    .unwrap();
    let list = format!("/api/v1/edge/deployments?nodeId={small_id}");
    let (_, listed) = call(&app, &admin, "GET", &list, None).await;
    assert_eq!(listed["total"], 1);
    assert_eq!(
        listed["deployments"][0]["configJson"],
        json!({ "every": 5 })
    );
    let path = format!("/api/v1/edge/deployments/{deployment}");
    let (_, one) = call(&app, &admin, "GET", &path, None).await;
    assert_eq!(one["deployment"]["taskType"], "monitoring");

    for path in [
        format!("{NODES}/none"),
        "/api/v1/edge/deployments/none".into(),
    ] {
        let (status, _) = call(&app, &admin, "GET", &path, None).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }
    let (status, _) = call(&app, &test_token("operator"), "GET", NODES, None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}
