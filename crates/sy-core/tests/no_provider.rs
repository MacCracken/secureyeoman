//! The other tests must not call the model providers of whoever runs them. A
//! file of its own, for a process whose environment nothing has read yet.

#[allow(dead_code)]
mod common;

use axum::http::StatusCode;
use serde_json::json;
use sy_core::llm::PROVIDERS;
use sy_core::server::build_router;

#[tokio::test]
async fn a_provider_of_the_environment_is_never_used() {
    let ollama = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", ollama.local_addr().unwrap());
    for (name, value) in [
        ("OLLAMA_HOST", url.as_str()),
        ("ANTHROPIC_API_KEY", "somebody-s-key"),
        ("GROQ_API_KEY", "somebody-s-key"),
        ("LMSTUDIO_BASE_URL", &url),
    ] {
        // SAFETY: the only test of this process, before the server reads it.
        unsafe { std::env::set_var(name, value) };
    }
    let state = common::test_state();
    for provider in PROVIDERS {
        assert!(!provider.is_configured(), "{}", provider.id);
    }
    drop(state);

    // What is stored is embedded for the search.
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    let content = format!("a note {}", uuid::Uuid::now_v7());
    let body = json!({ "content": content, "type": "semantic", "source": "test" });
    let stored = common::call(&app, &admin, "POST", "/api/v1/brain/memories", Some(&body));
    tokio::select! {
        (status, answer) = stored => assert_eq!(status, StatusCode::CREATED, "{answer}"),
        _ = ollama.accept() => panic!("the provider was called"),
    }
    sqlx::query("DELETE FROM brain.memories WHERE content = $1")
        .bind(&content)
        .execute(&pool)
        .await
        .unwrap();
}
