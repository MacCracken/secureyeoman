//! Database-backed tests of the execution traces the TS gateway recorded.
//! Skipped unless `SY_TEST_DATABASE_URL` is set (see `common::db_state`).

#[allow(dead_code)]
mod common;

use axum::http::StatusCode;
use common::{authed_request as req, json, send};
use serde_json::{Value, json as j};
use sy_core::server::build_router;

const TRACES: &str = "/api/v1/agent-replay/traces";

#[tokio::test]
async fn traces_are_read_compared_and_deleted() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let call = async |method: &str, path: &str, role: &str| -> (StatusCode, Value) {
        let token = common::test_token(role);
        let (status, bytes) = send(app.clone(), req(method, path, &token, None)).await;
        (status, json(&bytes))
    };
    let get = async |path: &str| call("GET", path, "admin").await;

    let tag = uuid::Uuid::now_v7().simple().to_string();
    let [first, again, foreign] = ["a", "b", "c"].map(|name| format!("{name}-{tag}"));
    let steps = j!([
        {"type": "llm_call", "index": 0, "model": "m", "inputTokens": 5, "outputTokens": 2,
         "responseText": "hm"},
        {"type": "tool_call", "index": 1, "toolName": "search", "args": {"q": "x"},
         "result": "one", "blocked": false, "isError": false},
        {"type": "tool_call", "index": 2, "toolName": "shell", "args": {}, "result": "",
         "blocked": true, "isError": false},
        {"type": "guard_check", "index": 3, "guardName": "g", "passed": true, "findingCount": 0},
    ]);
    let other_steps = j!([
        {"type": "llm_call", "index": 0, "model": "m", "inputTokens": 5, "outputTokens": 2,
         "responseText": "hm"},
        {"type": "tool_call", "index": 1, "toolName": "search", "args": {"q": "y"},
         "result": "one", "blocked": false, "isError": false},
        {"type": "error", "index": 2, "message": "gone"},
    ]);
    for (id, source, steps, tenant, created_at) in [
        (&first, None, &steps, "default", 1_i64),
        (&again, Some(&first), &other_steps, "default", 2),
        (&foreign, None, &steps, "elsewhere", 3),
    ] {
        sqlx::query(
            "INSERT INTO agent_replay.traces (id, conversation_id, model, provider, input, output,
                 steps, total_duration_ms, total_input_tokens, total_output_tokens,
                 total_cost_usd, success, tags, is_replay, source_trace_id, created_at, tenant_id)
             VALUES ($1, $2, 'm', 'p', 'in', 'out', $3, 100 * $4, 5, 2, 0.5, true, $5, $4 = 2, $6,
                     $4, $7)",
        )
        .bind(id)
        .bind(&tag)
        .bind(steps)
        .bind(created_at)
        .bind(j!([format!("t{created_at}-{tag}"), "all"]))
        .bind(source)
        .bind(tenant)
        .execute(&pool)
        .await
        .unwrap();
    }

    // Lists leave the steps out, and another tenant's traces.
    let ids = |list: &Value| -> Vec<String> {
        let items = list["items"].as_array().unwrap().iter();
        items
            .map(|t| t["id"].as_str().unwrap().to_string())
            .collect()
    };
    let (status, list) = get(&format!("{TRACES}?conversationId={tag}")).await;
    assert_eq!(status, StatusCode::OK, "{list}");
    assert_eq!(ids(&list), [again.as_str(), &first], "newest first");
    assert_eq!(list["total"], 2);
    assert_eq!(list["items"][0]["steps"], j!([]));
    for (filter, expected) in [
        ("isReplay=true".to_string(), &again),
        ("isReplay=false".to_string(), &first),
        (format!("tags=nothing,t1-{tag}"), &first),
        ("limit=1".to_string(), &again),
        ("limit=1&offset=1".to_string(), &first),
    ] {
        let (_, list) = get(&format!("{TRACES}?conversationId={tag}&{filter}")).await;
        assert_eq!(ids(&list), [expected.as_str()], "{filter}");
    }

    let (status, trace) = get(&format!("{TRACES}/{first}")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(trace["steps"], steps);
    assert_eq!(trace["totalDurationMs"], 100);
    assert_eq!(trace["createdAt"], 1);
    assert_eq!(trace.get("label"), None, "what it has not is left out");
    let (_, chain) = get(&format!("{TRACES}/{again}/chain")).await;
    let chain: Vec<_> = chain["chain"].as_array().unwrap().iter().collect();
    assert_eq!(chain.len(), 2);
    assert_eq!((&chain[0]["id"], &chain[1]["id"]), (&j!(first), &j!(again)));

    let (_, summary) = get(&format!("{TRACES}/{first}/summary")).await;
    assert_eq!(
        summary,
        j!({
            "id": first, "model": "m", "provider": "p", "success": true, "totalDurationMs": 100,
            "totalTokens": 7, "totalCostUsd": 0.5, "stepCount": 4, "llmCallCount": 1,
            "toolCallCount": 2, "guardCheckCount": 1, "errorCount": 0,
            "toolNames": ["search", "shell"], "blockedTools": 1, "isReplay": false,
        })
    );

    let diff = |a: &str, b: &str| format!("/api/v1/agent-replay/diff?traceA={a}&traceB={b}");
    let (status, compared) = get(&diff(&first, &again)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(compared["traceB"], j!({"id": again, "model": "m"}));
    assert_eq!(compared["outputMatch"], true);
    assert_eq!(compared["durationDiffMs"], 100);
    assert_eq!(
        compared["toolCallDiffs"],
        j!([
            {"toolName": "search", "status": "args_differ", "detailA": "{\"q\":\"x\"}",
             "detailB": "{\"q\":\"y\"}"},
            {"toolName": "shell", "status": "removed_in_b"},
        ])
    );
    let alignment = compared["stepAlignment"].as_array().unwrap();
    let matches: Vec<_> = alignment.iter().map(|step| &step["match"]).collect();
    assert_eq!(
        j!(matches),
        j!(["exact", "similar", "different", "missing_b"])
    );
    assert_eq!(
        alignment[2]["summary"],
        "A: Tool: shell [BLOCKED] vs B: Error: gone"
    );
    assert_eq!(alignment[3]["indexB"], Value::Null);
    let (status, _) = get(&diff(&first, "")).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = get(&diff(&first, &foreign)).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // There is no engine to run one again, and no made-up answer.
    let (status, answer) = call("POST", &format!("{TRACES}/{first}/replay"), "admin").await;
    assert_eq!(status, StatusCode::NOT_IMPLEMENTED);
    assert!(
        answer["message"]
            .as_str()
            .unwrap()
            .contains("replay engine")
    );

    // Another tenant's trace is not there, in any way; and only an
    // administrator gets at these at all.
    for (method, path) in [
        ("GET", format!("{TRACES}/{foreign}")),
        ("GET", format!("{TRACES}/{foreign}/chain")),
        ("GET", format!("{TRACES}/{foreign}/summary")),
        ("POST", format!("{TRACES}/{foreign}/replay")),
        ("DELETE", format!("{TRACES}/{foreign}")),
    ] {
        let (status, _) = call(method, &path, "admin").await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{method} {path}");
        let (status, _) = call(method, &path, "operator").await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{method} {path}");
    }
    let (status, answer) = call("DELETE", &format!("{TRACES}/{first}"), "admin").await;
    assert_eq!((status, answer), (StatusCode::OK, j!({"ok": true})));
    let (status, _) = get(&format!("{TRACES}/{first}")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    sqlx::query("DELETE FROM agent_replay.traces WHERE conversation_id = $1")
        .bind(&tag)
        .execute(&pool)
        .await
        .unwrap();
}
