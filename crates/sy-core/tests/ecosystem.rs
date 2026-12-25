//! Ecosystem services and the Ifran streams against a stand-in upstream. The
//! service addresses come from the environment, so this file is one test that
//! sets them before any thread is started.

#[allow(dead_code)]
mod common;

use std::convert::Infallible;
use std::time::Duration;

use axum::Json;
use axum::body::{Body, Bytes};
use axum::extract::Request;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use common::{authed_request, call, test_app, test_token};
use futures::{StreamExt, stream};
use serde_json::{Value, json};
use tower::ServiceExt;

const EVENTS: &str = "event: token\ndata: {\"t\":\"a\"}\nid: 1\n\n";

/// Sends one event, then keeps the stream open for good.
async fn open_stream(_: Request) -> Body {
    let first = stream::iter([Ok::<_, Infallible>(Bytes::from_static(EVENTS.as_bytes()))]);
    Body::from_stream(first.chain(stream::pending()))
}

async fn profiles(headers: HeaderMap) -> Result<Json<Value>, StatusCode> {
    if headers.get("x-api-key").is_none_or(|k| k != "runtime-key") {
        return Err(StatusCode::UNAUTHORIZED);
    }
    Ok(Json(json!({ "profiles": [{
        "preset": "strict", "seccomp_mode": "strict", "landlock_rules_count": 4,
        "network_enabled": false, "allow_process_spawn": false,
        "max_memory_mb": 256, "allowed_hosts": [],
    }] })))
}

#[test]
fn services_are_probed_and_streams_relayed_as_they_arrive() {
    let bound = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    bound.set_nonblocking(true).unwrap();
    let up = format!("http://{}", bound.local_addr().unwrap());
    // Nothing listens on a port that was just given back.
    let down = {
        let gone = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        format!("http://{}", gone.local_addr().unwrap())
    };
    common::forget_providers();
    // SAFETY: the only test of this binary, and no thread reads the
    // environment before the runtime below exists.
    unsafe {
        for (name, value) in [
            ("AGNOS_RUNTIME_URL", up.as_str()),
            ("AGNOS_GATEWAY_API_KEY", "gateway-key"),
            ("AGNOS_RUNTIME_API_KEY", "runtime-key"),
            ("DELTA_URL", &up),
            ("IFRAN_API_URL", &up),
            ("MNEME_URL", &down),
        ] {
            std::env::set_var(name, value);
        }
        std::env::remove_var("DELTA_API_TOKEN");
    }
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let upstream = axum::Router::new()
            .route("/health", get(|| async { "ok" }))
            .route("/v1/health", get(|| async { "ok" }))
            .route("/v1/sandbox/profiles/list", get(profiles))
            .route("/api/v1/inference/stream", post(open_stream))
            .route("/api/v1/training/jobs/j1/stream", get(open_stream));
        let listener = tokio::net::TcpListener::from_std(bound).unwrap();
        tokio::spawn(async move { axum::serve(listener, upstream).await.unwrap() });
        delta_is_connected_as_a_forge(&up).await;
        probes_say_what_they_found().await;
        streams_do_not_wait_for_the_end().await;
    });
}

/// `DELTA_URL` connects the forge without anyone adding it.
async fn delta_is_connected_as_a_forge(up: &str) {
    let (app, admin) = (test_app(), test_token("admin"));
    let path = "/api/v1/forge/connections";
    let (status, list) = call(&app, &admin, "GET", path, None).await;
    assert_eq!(status, StatusCode::OK);
    let key = format!("delta:{}", up.trim_start_matches("http://"));
    assert_eq!(
        list["connections"],
        json!([{ "key": key, "provider": "delta", "baseUrl": up }])
    );
}

async fn probes_say_what_they_found() {
    let (app, admin) = (test_app(), test_token("admin"));
    let at = async |method: &str, path: &str| {
        let path = format!("/api/v1/ecosystem/services{path}");
        call(&app, &admin, method, &path, None).await
    };

    // Nothing is claimed about a service nobody asked.
    let (status, list) = at("GET", "").await;
    assert_eq!(status, StatusCode::OK);
    let services = list["services"].as_array().unwrap();
    assert_eq!(services.len(), 12);
    for service in services {
        assert_eq!(service["status"], "disconnected", "{service}");
        assert_eq!(service["enabled"], false);
        assert_eq!(service["lastProbeAt"], Value::Null);
        assert!(service["displayName"].is_string());
    }
    let (_, none) = at("GET", "/agnos/sandbox-profiles").await;
    assert_eq!(none, json!({ "profiles": [], "status": "disconnected" }));

    let (status, down) = at("POST", "/mneme/probe").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(down["status"], "unreachable");
    assert!(down["error"].is_string(), "{down}");
    let (status, refused) = at("POST", "/mneme/enable").await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert_eq!(refused["service"]["enabled"], false);
    assert!(refused["error"].is_string());

    // Reachable, but its key is not configured.
    let (status, refused) = at("POST", "/delta/enable").await;
    assert_eq!(status, StatusCode::NOT_IMPLEMENTED);
    assert!(
        refused["message"]
            .as_str()
            .unwrap()
            .contains("DELTA_API_TOKEN")
    );
    let (_, delta) = at("GET", "/delta").await;
    assert_eq!(delta["enabled"], false);
    assert_eq!(delta["secretsProvisioned"], false);

    let (status, agnos) = at("POST", "/agnos/enable").await;
    assert_eq!(status, StatusCode::OK, "{agnos}");
    assert_eq!(agnos["status"], "connected");
    assert_eq!(agnos["enabled"], true);
    assert!(agnos["lastProbeLatencyMs"].is_number());
    let (status, profiles) = at("GET", "/agnos/sandbox-profiles").await;
    assert_eq!(status, StatusCode::OK, "{profiles}");
    assert_eq!(profiles["profiles"][0]["name"], "strict");
    assert_eq!(profiles["profiles"][0]["landlock"], true);
    let (_, off) = at("POST", "/agnos/disable").await;
    assert_eq!(off["status"], "disconnected");
    assert_eq!(off["enabled"], false);

    let (status, _) = at("POST", "/nothing/probe").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

async fn streams_do_not_wait_for_the_end() {
    let (app, admin) = (test_app(), test_token("admin"));
    for (method, path, body) in [
        (
            "POST",
            "/api/v1/ifran/inference/stream",
            Some("{\"prompt\":\"hi\"}"),
        ),
        ("GET", "/api/v1/ifran/training/jobs/j1/stream", None),
    ] {
        let relayed = async {
            let request = authed_request(method, path, &admin, body);
            let response = app.clone().oneshot(request).await.unwrap();
            assert_eq!(response.status(), StatusCode::OK, "{path}");
            assert_eq!(response.headers()["content-type"], "text/event-stream");
            let first = response.into_body().into_data_stream().next().await;
            first.expect("an event").unwrap()
        };
        let first = tokio::time::timeout(Duration::from_secs(10), relayed)
            .await
            .unwrap_or_else(|_| panic!("{path}: nothing before the upstream closed"));
        assert_eq!(first, EVENTS, "{path}");
    }
}
