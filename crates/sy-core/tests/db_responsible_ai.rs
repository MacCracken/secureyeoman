//! Database-backed responsible-AI and batch tests. Skipped unless
//! `SY_TEST_DATABASE_URL` is set (see `common::db_state`).

#[allow(dead_code)]
mod common;

use axum::http::StatusCode;
use common::call;
use serde_json::{Value, json};
use sy_core::server::build_router;
use uuid::Uuid;

const CARDS: &str = "/api/v1/responsible-ai/model-cards";

#[tokio::test]
async fn model_cards_are_written_and_read() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let app = build_router(state);
    let operator = common::test_token("operator");
    let personality = Uuid::now_v7().to_string();
    let new = json!({ "personalityId": personality, "modelName": "mine:7b" });
    let (status, first) = call(&app, &operator, "POST", CARDS, Some(&new)).await;
    assert_eq!(status, StatusCode::CREATED, "{first}");
    assert_eq!(
        first["intendedUse"],
        "General-purpose conversational AI assistant."
    );
    // Nobody classified it, so it carries no class.
    assert!(first.get("riskClassification").is_none());
    let new = json!({
        "personalityId": personality, "modelName": "mine:8b", "version": "2",
        "intendedUse": "Triage", "limitations": "English only",
        "ethicalConsiderations": "Tell people", "riskClassification": "high",
    });
    let (status, second) = call(&app, &operator, "POST", CARDS, Some(&new)).await;
    assert_eq!(status, StatusCode::CREATED, "{second}");
    for refused in [
        json!({ "personalityId": personality }),
        json!({ "personalityId": personality, "modelName": "m", "riskClassification": "fine" }),
    ] {
        let (status, _) = call(&app, &operator, "POST", CARDS, Some(&refused)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }

    let one = format!("{CARDS}/{}", second["id"].as_str().unwrap());
    let auditor = common::test_token("auditor");
    let (_, read) = call(&app, &auditor, "GET", &one, None).await;
    assert_eq!(read, second);
    let latest = format!("{CARDS}/by-personality/{personality}");
    let (_, read) = call(&app, &auditor, "GET", &latest, None).await;
    assert_eq!(read, second);
    let list = format!("{CARDS}?personalityId={personality}");
    let (_, listed) = call(&app, &auditor, "GET", &list, None).await;
    assert_eq!(listed, json!({ "items": [second, first] }));

    let request = common::authed_get(&format!("{one}/markdown"), &auditor);
    let (status, text) = common::send(app.clone(), request).await;
    assert_eq!(status, StatusCode::OK);
    let text = String::from_utf8(text.to_vec()).unwrap();
    let expected = format!(
        "# Model Card: mine:8b\n\n**Version**: 2\n**Personality**: {personality}\n\
         **EU AI Act Risk Classification**: high\n\n## Intended Use\n\nTriage\n\n\
         ## Limitations\n\nEnglish only\n\n## Ethical Considerations\n\nTell people\n\n---\n"
    );
    assert!(text.starts_with(&expected), "{text}");

    let nowhere = Uuid::now_v7();
    for path in [
        format!("{CARDS}/{nowhere}"),
        format!("{CARDS}/{nowhere}/markdown"),
        format!("{CARDS}/by-personality/{nowhere}"),
    ] {
        let (status, _) = call(&app, &auditor, "GET", &path, None).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{path}");
    }
}

#[tokio::test]
async fn batch_jobs_are_read_and_cancelled() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    let id: Uuid = sqlx::query_scalar(
        "INSERT INTO ai.batch_inference_jobs (name, prompts, total_prompts, status)
         VALUES ('Nightly', '[{\"id\": \"1\", \"prompt\": \"Hi\"}]', 1, 'running') RETURNING id",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    let one = format!("/api/v1/ai/batch/{id}");
    let (status, job) = call(&app, &admin, "GET", &one, None).await;
    assert_eq!(status, StatusCode::OK, "{job}");
    assert_eq!(job["totalPrompts"], 1);
    assert_eq!(job["prompts"][0]["prompt"], "Hi");
    assert_eq!(job["results"], json!([]));
    let (_, jobs) = call(&app, &admin, "GET", "/api/v1/ai/batch", None).await;
    assert!(jobs.as_array().unwrap().contains(&job));

    let (status, answer) = call(&app, &admin, "DELETE", &one, None).await;
    assert_eq!((status, answer), (StatusCode::OK, json!({ "ok": true })));
    let (_, job) = call(&app, &admin, "GET", &one, None).await;
    assert_eq!(job["status"], "cancelled");
    assert!(job["completedAt"].is_string());
    let (status, _) = call(&app, &admin, "DELETE", &one, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn what_this_server_does_not_do_is_not_pretended() {
    let app = common::test_app();
    let admin = common::test_token("admin");
    for (method, path) in [
        ("POST", "/responsible-ai/cohort-analysis"),
        ("GET", "/responsible-ai/cohort-analysis?evalRunId=1"),
        ("GET", "/responsible-ai/cohort-analysis/1"),
        ("POST", "/responsible-ai/fairness"),
        ("GET", "/responsible-ai/fairness?evalRunId=1"),
        ("POST", "/responsible-ai/shap"),
        ("GET", "/responsible-ai/shap/1"),
        ("GET", "/responsible-ai/provenance?datasetId=1"),
        ("GET", "/responsible-ai/provenance/summary/1"),
        ("GET", "/responsible-ai/provenance/user/1"),
        ("POST", "/responsible-ai/provenance/redact/1"),
        ("POST", "/ai/batch"),
        ("POST", "/ai/cache/clear"),
        ("POST", "/ai/warmup"),
    ] {
        let body = (method == "POST").then(|| json!({}));
        let path = format!("/api/v1{path}");
        let (status, answer) = call(&app, &admin, method, &path, body.as_ref()).await;
        assert_eq!(
            status,
            StatusCode::NOT_IMPLEMENTED,
            "{method} {path}: {answer}"
        );
        let message = answer["message"].as_str().unwrap();
        assert!(message.starts_with("This server"), "{path}: {message}");
    }
    let (status, stats) = call(&app, &admin, "GET", "/api/v1/ai/cache/stats", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        stats,
        json!({ "lru": Value::Null, "semantic": Value::Null })
    );
    // Every request used to pass a policy check that did not exist.
    let (status, _) = common::send(
        app,
        common::authed_post("/api/v1/responsible-ai/evaluate", &admin, "{}"),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}
