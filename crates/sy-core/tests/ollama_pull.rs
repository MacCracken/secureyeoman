//! Downloading a model through Ollama: its progress arrives while the download
//! runs, in the shape the dashboard reads, and nobody has to stay for it.

#[allow(dead_code)]
mod common;

use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::extract::{Json, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use common::{authed_request, test_app, test_token};
use http_body_util::BodyExt;
use serde_json::{Value, json as j};
use tokio::sync::Notify;
use tower::ServiceExt;

#[derive(Default)]
struct Ollama {
    /// The download goes on when this is notified.
    go_on: Notify,
    /// Notified when all of it was taken.
    taken: Notify,
}

async fn pull(State(ollama): State<Arc<Ollama>>, Json(body): Json<Value>) -> Response {
    assert_eq!(body["stream"], true);
    let last = match body["model"].as_str().unwrap() {
        "missing" => return (StatusCode::NOT_FOUND, "no such model").into_response(),
        "broken" => vec![j!({ "error": "no space left on device" })],
        "cut-off" => vec![],
        _ => vec![j!({ "status": "verifying" }), j!({ "status": "success" })],
    };
    let (tx, rx) = tokio::sync::mpsc::channel::<Result<String, std::io::Error>>(1);
    tokio::spawn(async move {
        let first = j!({ "status": "pulling abc", "digest": "abc", "total": 200, "completed": 50 });
        // A line comes in two chunks.
        let line = format!("{first}\n");
        let (one, two) = line.split_at(20);
        for piece in [one, two] {
            tx.send(Ok(piece.to_string())).await.unwrap();
        }
        ollama.go_on.notified().await;
        for line in last {
            // More than the buffers between here and there hold.
            for _ in 0..200 {
                let filler = j!({ "status": "x".repeat(10_000) });
                if tx.send(Ok(format!("{filler}\n"))).await.is_err() {
                    return;
                }
            }
            if tx.send(Ok(format!("{line}\n"))).await.is_err() {
                return;
            }
        }
        ollama.taken.notify_one();
    });
    Body::from_stream(tokio_stream::wrappers::ReceiverStream::new(rx)).into_response()
}

async fn ask(model: &str) -> Response {
    let body = j!({ "model": model }).to_string();
    let path = "/api/v1/model/ollama/pull";
    let request = authed_request("POST", path, &test_token("admin"), Some(&body));
    let answer = test_app().oneshot(request);
    tokio::time::timeout(Duration::from_secs(20), answer)
        .await
        .expect("an answer before the download is complete")
        .unwrap()
}

/// The next event, without its fillers.
async fn next(body: &mut Body) -> Option<Value> {
    loop {
        let frame = tokio::time::timeout(Duration::from_secs(20), body.frame())
            .await
            .expect("an event in time")?;
        let bytes = frame.unwrap().into_data().unwrap();
        let text = std::str::from_utf8(&bytes).unwrap();
        let Some(data) = text.strip_prefix("data: ") else {
            continue; // a keep-alive
        };
        let event: Value = serde_json::from_str(data).unwrap();
        if !event["status"].as_str().unwrap_or("").starts_with("xxx") {
            return Some(event);
        }
    }
}

#[tokio::test]
async fn progress_arrives_while_the_download_runs() {
    let ollama = Arc::new(Ollama::default());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let app = axum::Router::new()
        .route("/api/pull", post(pull))
        .with_state(ollama.clone());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    common::forget_providers();
    // SAFETY: the only test of this process, before the server reads it.
    unsafe { std::env::set_var("OLLAMA_HOST", url) };

    let mut body = ask("llama3.2").await.into_body();
    let first = next(&mut body).await.unwrap();
    assert_eq!((&first["completed"], &first["total"]), (&j!(50), &j!(200)));
    ollama.go_on.notify_one();
    assert_eq!(next(&mut body).await.unwrap()["status"], "verifying");
    assert_eq!(next(&mut body).await.unwrap()["status"], "success");
    assert_eq!(next(&mut body).await.unwrap(), j!({ "status": "done" }));
    assert_eq!(next(&mut body).await, None);
    ollama.taken.notified().await;

    // The page is closed: the download is taken to its end all the same.
    let mut body = ask("llama3.2").await.into_body();
    next(&mut body).await.unwrap();
    drop(body);
    ollama.go_on.notify_one();
    tokio::time::timeout(Duration::from_secs(20), ollama.taken.notified())
        .await
        .expect("the download went on");

    for (model, error) in [
        ("broken", "no space left on device"),
        ("cut-off", "before it was complete"),
    ] {
        let mut body = ask(model).await.into_body();
        next(&mut body).await.unwrap();
        ollama.go_on.notify_one();
        let last = next(&mut body).await.unwrap();
        assert!(last["error"].as_str().unwrap().contains(error), "{last}");
        assert_eq!(next(&mut body).await, None);
    }
    assert_eq!(ask("missing").await.status(), StatusCode::NOT_FOUND);
    assert_eq!(ask(" ").await.status(), StatusCode::BAD_REQUEST);
}
