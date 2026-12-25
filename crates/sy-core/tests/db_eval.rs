//! Database-backed agent evaluation tests: scenarios, suites and stored runs.
//! Skipped unless `SY_TEST_DATABASE_URL` is set (see `common::db_state`).

#[allow(dead_code)]
mod common;

use axum::http::StatusCode;
use common::call;
use serde_json::{Value, json};
use sy_core::server::build_router;
use uuid::Uuid;

const BASE: &str = "/api/v1/eval";

#[tokio::test]
async fn scenarios_are_created_changed_and_deleted() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let app = build_router(state);
    let admin = common::test_token("admin");
    let id = format!("s-{}", Uuid::now_v7());
    let category = format!("c-{id}");
    let scenarios = format!("{BASE}/scenarios");
    let one = format!("{scenarios}/{id}");
    let new = json!({
        "id": id, "name": "Greets", "input": "Hi", "category": category, "model": "gpt-4o",
        "expectedToolCalls": [{ "name": "wave" }],
        "outputAssertions": [{ "type": "contains", "value": "hello" }],
    });
    let (status, scenario) = call(&app, &admin, "POST", &scenarios, Some(&new)).await;
    assert_eq!(status, StatusCode::CREATED, "{scenario}");
    assert_eq!(
        scenario,
        json!({
            "id": id, "name": "Greets", "description": "", "category": category, "tags": [],
            "input": "Hi", "conversationHistory": [],
            "expectedToolCalls": [{ "name": "wave", "required": true }],
            "orderedToolCalls": false, "forbiddenToolCalls": [],
            "outputAssertions": [{ "type": "contains", "value": "hello", "caseSensitive": false }],
            "maxTokens": null, "maxDurationMs": 60000, "personalityId": null, "skillIds": [],
            "model": "gpt-4o",
        })
    );
    let (status, _) = call(&app, &admin, "POST", &scenarios, Some(&new)).await;
    assert_eq!(status, StatusCode::CONFLICT);
    for refused in [
        json!({ "name": "No id", "input": "x" }),
        json!({ "id": "x", "name": " ", "input": "x" }),
        json!({ "id": "x", "name": "x", "input": "x", "maxDurationMs": 0 }),
    ] {
        let (status, body) = call(&app, &admin, "POST", &scenarios, Some(&refused)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    }

    let patch = json!({ "input": "Hello", "maxTokens": 500, "tags": ["a"], "model": null });
    let (status, changed) = call(&app, &admin, "PUT", &one, Some(&patch)).await;
    assert_eq!(status, StatusCode::OK, "{changed}");
    assert_eq!(changed["input"], "Hello");
    assert_eq!(changed["maxTokens"], 500);
    assert_eq!(changed["tags"], json!(["a"]));
    assert_eq!(changed["model"], Value::Null);
    assert_eq!(changed["name"], "Greets");
    assert_eq!(changed["outputAssertions"], scenario["outputAssertions"]);
    let (_, read) = call(&app, &admin, "GET", &one, None).await;
    assert_eq!(read, changed);
    let filtered = format!("{scenarios}?category={category}&limit=1");
    let (_, list) = call(&app, &admin, "GET", &filtered, None).await;
    assert_eq!(
        (&list["total"], &list["items"]),
        (&json!(1), &json!([changed]))
    );

    let (status, _) = call(&app, &admin, "DELETE", &one, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    for (method, body) in [("DELETE", None), ("GET", None), ("PUT", Some(&patch))] {
        let (status, _) = call(&app, &admin, method, &one, body).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{method}");
    }
}

#[tokio::test]
async fn suites_and_their_past_runs_are_read() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    let id = format!("suite-{}", Uuid::now_v7());
    let suites = format!("{BASE}/suites");
    let one = format!("{suites}/{id}");
    let new = json!({ "id": id, "name": "Nightly", "scenarioIds": ["a", "b"], "maxCostUsd": 1.5 });
    let (status, suite) = call(&app, &admin, "POST", &suites, Some(&new)).await;
    assert_eq!(status, StatusCode::CREATED, "{suite}");
    assert_eq!(
        suite,
        json!({
            "id": id, "name": "Nightly", "description": "", "scenarioIds": ["a", "b"],
            "maxCostUsd": 1.5, "concurrency": 1,
        })
    );
    let (status, _) = call(&app, &admin, "POST", &suites, Some(&new)).await;
    assert_eq!(status, StatusCode::CONFLICT);
    let greedy = json!({ "id": "x", "name": "x", "scenarioIds": [], "concurrency": 21 });
    let (status, _) = call(&app, &admin, "POST", &suites, Some(&greedy)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (_, read) = call(&app, &admin, "GET", &one, None).await;
    assert_eq!(read, suite);
    let (_, list) = call(&app, &admin, "GET", &suites, None).await;
    assert!(list["total"].as_i64() >= Some(1));
    assert!(list["items"].as_array().unwrap().contains(&suite));

    let run = format!("run-{id}");
    sqlx::query(
        "INSERT INTO eval.suite_runs
           (id, suite_id, suite_name, passed, total_scenarios, passed_count, failed_count,
            total_cost_usd, started_at, completed_at)
         VALUES ($1, $2, 'Nightly', false, 2, 1, 1, 0.25, 1000, 2000)",
    )
    .bind(&run)
    .bind(&id)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO eval.scenario_runs
           (id, suite_run_id, scenario_id, scenario_name, passed, status, forbidden_violations,
            error_message)
         VALUES ($1 || '-1', $1, 'a', 'Greets', false, 'failed', '[\"rm\"]', 'called rm')",
    )
    .bind(&run)
    .execute(&pool)
    .await
    .unwrap();
    let runs = format!("{BASE}/runs?suiteId={id}");
    let (_, list) = call(&app, &admin, "GET", &runs, None).await;
    assert_eq!(list["total"], 1);
    assert_eq!(list["items"][0]["totalCostUsd"], 0.25);
    assert_eq!(list["items"][0]["results"], json!([]));
    let (status, detail) = call(&app, &admin, "GET", &format!("{BASE}/runs/{run}"), None).await;
    assert_eq!(status, StatusCode::OK, "{detail}");
    assert_eq!(detail["startedAt"], 1000);
    let result = &detail["results"][0];
    assert_eq!(result["scenarioName"], "Greets");
    assert_eq!(result["forbiddenToolCallViolations"], json!(["rm"]));
    assert_eq!(result["errorMessage"], "called rm");
    assert!(result.get("model").is_none());

    let (status, _) = call(&app, &admin, "DELETE", &one, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let missing_run = format!("{BASE}/runs/{run}");
    for (method, path) in [("GET", &one), ("DELETE", &one), ("GET", &missing_run)] {
        let (status, _) = call(&app, &admin, method, path, None).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{method} {path}");
    }
}

/// No runner: a run is refused, not recorded as "running" for ever.
#[tokio::test]
async fn running_an_evaluation_answers_501() {
    let app = common::test_app();
    let admin = common::test_token("admin");
    for path in ["/scenarios/s/run", "/suites/s/run"] {
        let path = format!("{BASE}{path}");
        let (status, body) = call(&app, &admin, "POST", &path, None).await;
        assert_eq!(status, StatusCode::NOT_IMPLEMENTED, "{path}: {body}");
        assert!(
            body["message"]
                .as_str()
                .unwrap()
                .contains("no evaluation runner")
        );
    }
}
