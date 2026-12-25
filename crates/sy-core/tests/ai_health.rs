//! The health of the default model, which the dashboard warns from.

#[allow(dead_code)]
mod common;

use axum::routing::get;
use common::{authed_get, json, send, test_app, test_token};
use serde_json::{Value, json as j};

async fn health() -> Value {
    let request = authed_get("/api/v1/ai/health", &test_token("admin"));
    let (status, body) = send(test_app(), request).await;
    assert_eq!(status, 200);
    json(&body)
}

#[tokio::test]
async fn a_local_provider_is_asked_and_of_a_cloud_one_the_key_is_looked_at() {
    // The first state clears the providers of the environment.
    let _ = test_app();
    // SAFETY: the only test of this process; nothing else reads them meanwhile.
    let set = |name: &str, value: &str| unsafe { std::env::set_var(name, value) };
    set("ANTHROPIC_API_KEY", "");
    set("OPENAI_API_KEY", "");
    set("HOOSH_URL", "http://127.0.0.1:1");
    let down = j!({
        "status": "unreachable", "provider": "hoosh", "model": "default",
        "local": true, "baseUrl": "http://127.0.0.1:1",
    });
    assert_eq!(health().await, down);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let app = axum::Router::new().route("/v1/models", get(async || "{}"));
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    set("HOOSH_URL", &url);
    let up = health().await;
    assert_eq!(
        (&up["status"], &up["baseUrl"]),
        (&j!("reachable"), &j!(url))
    );
    assert!(up["latencyMs"].is_u64());

    set("ANTHROPIC_API_KEY", "not a real one");
    let cloud = health().await;
    assert_eq!(
        (&cloud["status"], &cloud["provider"], &cloud["local"]),
        (&j!("configured"), &j!("anthropic"), &j!(false))
    );
}
