//! Database-backed tests of `/metrics`, costs and conversation analytics:
//! figures come from stored records, and what nothing measures is null.
//! Skipped unless `SY_TEST_DATABASE_URL` is set.

#[allow(dead_code)]
mod common;

use axum::Router;
use axum::http::StatusCode;
use common::call;
use serde_json::{Value, json};
use sqlx::PgPool;
use sy_core::db::analytics;
use sy_core::db::audit::{self, NewAuditEntry};
use sy_core::server::build_router;

async fn get(app: &Router, path: &str) -> Value {
    let admin = common::test_token("admin");
    let (status, body) = call(app, &admin, "GET", path, None).await;
    assert_eq!(status, StatusCode::OK, "{path}: {body}");
    body
}

/// How much a figure grew; an unmeasured one counts from zero.
fn grown(before: &Value, after: &Value, pointer: &str) -> f64 {
    let read = |v: &Value| v.pointer(pointer).and_then(Value::as_f64);
    read(after).unwrap_or_else(|| panic!("{pointer} is not measured: {after}"))
        - read(before).unwrap_or(0.0)
}

async fn record_usage(pool: &PgPool, provider: &str, at: i64, cost: f64, latency_ms: i32) {
    sqlx::query(
        "INSERT INTO public.usage_records
           (provider, model, input_tokens, output_tokens, cached_tokens, total_tokens, cost_usd,
            recorded_at, personality_id, latency_ms)
         VALUES ($1, 'Sonnet-X', 100, 20, 5, 120, $2, $3, 'p1', $4)",
    )
    .bind(provider)
    .bind(cost)
    .bind(at)
    .bind(latency_ms)
    .execute(pool)
    .await
    .unwrap();
}

#[tokio::test]
async fn usage_and_cost_come_from_the_stored_records() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    let now = chrono::Utc::now().timestamp_millis();
    let provider = format!("prov-{}", uuid::Uuid::now_v7());

    // No record in the period: unknown, not zero.
    let none = analytics::usage_totals(&pool, i64::MAX, i64::MAX)
        .await
        .unwrap();
    assert_eq!(none.cost_usd_today, None);
    assert_eq!(none.tokens_used_today, None);
    assert_eq!(none.cost_usd_month, None);

    let before = get(&app, "/api/v1/metrics").await;
    record_usage(&pool, &provider, now, 0.25, 400).await;
    record_usage(&pool, &provider, now, 0.5, 200).await;
    record_usage(&pool, &provider, now - 40 * 86_400_000, 1.0, 100).await;
    sqlx::query(
        "INSERT INTO public.usage_error_records (provider, model, recorded_at)
         VALUES ($1, 'Sonnet-X', $2)",
    )
    .bind(&provider)
    .bind(now)
    .execute(&pool)
    .await
    .unwrap();

    let after = get(&app, "/api/v1/metrics").await;
    for (figure, by) in [
        ("costUsdToday", 0.75),
        ("costUsdMonth", 0.75),
        ("inputTokensToday", 200.0),
        ("outputTokensToday", 40.0),
        ("tokensCachedToday", 10.0),
        ("tokensUsedToday", 240.0),
        ("apiCallsTotal", 3.0),
    ] {
        let grew = grown(&before, &after, &format!("/resources/{figure}"));
        assert!((grew - by).abs() < 1e-6, "{figure} grew by {grew}");
    }
    assert!(after["resources"]["apiErrorsTotal"].as_i64().unwrap() >= 1);
    assert!(after["resources"]["apiLatencyAvgMs"].as_f64().unwrap() > 0.0);

    let breakdown = get(&app, "/api/v1/costs/breakdown").await;
    let ours = &breakdown["byProvider"][&provider];
    assert_eq!(ours["calls"], 3, "{breakdown}");
    assert_eq!(ours["costUsd"], 1.75);
    assert_eq!(ours["tokensUsed"], 360);
    assert_eq!(ours["errors"], 1);

    // The history tab: per day, filtered, with totals.
    let from = now - 3 * 86_400_000;
    let path = format!(
        "/api/v1/costs/history?provider={provider}&from={from}&to={now}&model=sonnet&personalityId=p1&groupBy=day"
    );
    let history = get(&app, &path).await;
    assert_eq!(history["records"].as_array().unwrap().len(), 1, "{history}");
    let day = &history["records"][0];
    let today = chrono::DateTime::from_timestamp_millis(now)
        .unwrap()
        .format("%Y-%m-%d")
        .to_string();
    assert_eq!(day["date"], today);
    assert_eq!(day["calls"], 2);
    assert_eq!(day["personalityId"], "p1");
    assert_eq!(history["totals"]["costUsd"], 0.75);
    assert_eq!(history["totals"]["totalTokens"], 240);
    let hourly = format!("/api/v1/costs/history?provider={provider}&groupBy=hour&from=&model=");
    let hourly = get(&app, &hourly).await;
    let date = hourly["records"][1]["date"].as_str().unwrap();
    assert!(date.starts_with(&format!("{today}T")), "{date}");
    assert!(date.ends_with(":00:00"), "{date}");
    let (status, _) = call(
        &app,
        &admin,
        "GET",
        "/api/v1/costs/history?from=yesterday",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Resetting counts errors and latency from now on.
    for stat in ["errors", "latency"] {
        let body = json!({ "stat": stat });
        let (status, reset) = call(&app, &admin, "POST", "/api/v1/costs/reset", Some(&body)).await;
        assert_eq!(status, StatusCode::OK, "{reset}");
        assert_eq!(reset["success"], true);
    }
    let reset = get(&app, "/api/v1/metrics").await;
    assert_eq!(reset["resources"]["apiErrorsTotal"], 0);
    assert_eq!(reset["resources"]["apiLatencyAvgMs"], Value::Null);
    let body = json!({ "stat": "cost" });
    let (status, _) = call(&app, &admin, "POST", "/api/v1/costs/reset", Some(&body)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn security_and_task_figures_are_counted_or_null() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let trail = state.audit().unwrap().clone();
    let app = build_router(state);

    let before = get(&app, "/api/v1/metrics").await;
    for (event, level, message) in [
        ("auth_failure", "warn", "Invalid admin password"),
        ("auth_success", "info", "Admin login"),
        // Not a login.
        ("auth_success", "info", "API key created"),
        ("permission_denied", "warn", "Denied"),
    ] {
        let entry = NewAuditEntry::new(event, level, message);
        audit::append(&pool, trail.signing_key(), &entry)
            .await
            .unwrap();
    }
    for (status, ms) in [
        ("completed", Some(100i64)),
        ("failed", Some(300)),
        ("pending", None),
    ] {
        sqlx::query(
            "INSERT INTO task.tasks
               (id, type, name, input_hash, status, security_context_json, created_at, duration_ms)
             VALUES ($1, 'execute', 'T', '', $2, '{}', $3, $4)",
        )
        .bind(uuid::Uuid::now_v7().to_string())
        .bind(status)
        .bind(chrono::Utc::now().timestamp_millis())
        .bind(ms)
        .execute(&pool)
        .await
        .unwrap();
    }

    let after = get(&app, "/api/v1/metrics").await;
    for (figure, by) in [
        ("/security/authFailuresTotal", 1.0),
        ("/security/authSuccessTotal", 1.0),
        ("/security/authAttemptsTotal", 2.0),
        ("/security/permissionDenialsTotal", 1.0),
        ("/security/auditEntriesTotal", 4.0),
        ("/security/eventsByType/auth_success", 2.0),
        ("/security/eventsBySeverity/warn", 2.0),
        ("/tasks/total", 3.0),
        ("/tasks/tasksToday", 3.0),
        ("/tasks/queueDepth", 1.0),
        ("/tasks/byStatus/failed", 1.0),
        ("/tasks/byType/execute", 3.0),
    ] {
        assert_eq!(grown(&before, &after, figure), by, "{figure}: {after}");
    }
    // The rate was a constant 1.0, whatever failed.
    let rate = after["tasks"]["successRate"].as_f64().unwrap();
    assert!(rate < 1.0, "{after}");
    assert!((after["tasks"]["failureRate"].as_f64().unwrap() - (1.0 - rate)).abs() < 1e-9);
    assert!(after["tasks"]["maxDurationMs"].as_i64().unwrap() >= 300);
    for unmeasured in [
        "activeSessions",
        "permissionChecksTotal",
        "rateLimitHitsTotal",
        "blockedRequestsTotal",
    ] {
        assert_eq!(after["security"][unmeasured], Value::Null, "{unmeasured}");
    }
}

/// Without a database nothing is known about tasks, usage or security.
#[tokio::test]
async fn without_a_database_nothing_is_reported_as_zero() {
    let body = get(&common::test_app(), "/api/v1/metrics").await;
    for pointer in [
        "/tasks/total",
        "/tasks/successRate",
        "/resources/costUsdToday",
        "/resources/tokensUsedToday",
        "/resources/apiErrorsTotal",
        "/security/authFailuresTotal",
        "/security/auditEntriesTotal",
        "/security/auditChainValid",
    ] {
        assert_eq!(
            body.pointer(pointer),
            Some(&Value::Null),
            "{pointer}: {body}"
        );
    }
    // Measured on the host, database or not.
    assert!(body["resources"]["memoryUsedMb"].as_u64().unwrap() > 0);
    let disk = &body["resources"];
    assert!(disk["diskUsedMb"].as_u64().unwrap() <= disk["diskLimitMb"].as_u64().unwrap());
}

#[tokio::test]
async fn conversation_analytics_read_what_was_analysed() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let tag = uuid::Uuid::now_v7().to_string();
    let now = chrono::Utc::now().timestamp_millis();
    let stale = now - 2 * 86_400_000;

    // One conversation with a follow-up, one given up on after one exchange.
    for (id, messages, updated) in [
        (format!("long-{tag}"), 4, now),
        (format!("short-{tag}"), 2, stale),
    ] {
        sqlx::query(
            "INSERT INTO chat.conversations (id, title, personality_id, created_at, updated_at)
             VALUES ($1, $1, $2, $3, $4)",
        )
        .bind(&id)
        .bind(&tag)
        .bind(stale)
        .bind(updated)
        .execute(&pool)
        .await
        .unwrap();
        for n in 0..messages {
            sqlx::query(
                "INSERT INTO chat.messages (id, conversation_id, role, content, created_at, tool_calls_json)
                 VALUES ($1, $2, 'assistant', 'x', $3, $4)",
            )
            .bind(format!("{id}-{n}"))
            .bind(&id)
            .bind(stale)
            .bind((n == 0).then(|| json!([{ "success": true }, { "success": messages == 4 }])))
            .execute(&pool)
            .await
            .unwrap();
        }
    }
    for (n, (sentiment, score)) in [("positive", 0.9f32), ("positive", 0.7), ("negative", 0.2)]
        .into_iter()
        .enumerate()
    {
        sqlx::query(
            "INSERT INTO analytics.turn_sentiments
               (conversation_id, message_id, personality_id, sentiment, score)
             VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(format!("long-{tag}"))
        .bind(format!("{tag}-{n}"))
        .bind(&tag)
        .bind(sentiment)
        .bind(score)
        .execute(&pool)
        .await
        .unwrap();
    }
    for (conversation, kind, count) in [("long", "technology", 3), ("short", "concept", 1)] {
        sqlx::query(
            "INSERT INTO analytics.conversation_entities
               (conversation_id, personality_id, entity_type, entity_value, mention_count)
             VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(format!("{conversation}-{tag}"))
        .bind(&tag)
        .bind(kind)
        .bind(format!("Rust {tag}"))
        .bind(count)
        .execute(&pool)
        .await
        .unwrap();
    }
    sqlx::query(
        "INSERT INTO analytics.key_phrases (personality_id, phrase, frequency, window_start, window_end)
         VALUES ($1, 'borrow checker', 7, now() - interval '1 day', now())",
    )
    .bind(&tag)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO analytics.usage_anomalies (anomaly_type, severity, details)
         VALUES ($1, 'high', '{\"messagesPerMinute\": 90}')",
    )
    .bind(&tag)
    .execute(&pool)
    .await
    .unwrap();

    let base = "/api/v1/analytics";
    let trend = get(&app, &format!("{base}/sentiment/trend/{tag}?days=30")).await;
    let day = &trend["trend"][0];
    assert_eq!(
        (&day["positive"], &day["negative"]),
        (&json!(2), &json!(1)),
        "{trend}"
    );
    assert!((day["avgScore"].as_f64().unwrap() - 0.6).abs() < 1e-6);
    assert_eq!(day["date"].as_str().unwrap().len(), 10);

    let engagement = get(&app, &format!("{base}/engagement/{tag}?periodDays=30")).await;
    assert_eq!(engagement["totalConversations"], 2, "{engagement}");
    assert_eq!(engagement["avgConversationLength"], 3.0);
    assert_eq!(engagement["followUpRate"], 0.5);
    assert_eq!(engagement["abandonmentRate"], 0.5);
    assert_eq!(engagement["toolCallSuccessRate"], 0.75);
    let all = get(&app, &format!("{base}/engagement?periodDays=30")).await;
    assert!(all["totalConversations"].as_i64().unwrap() >= 2);
    assert_eq!(all["personalityId"], Value::Null);
    let nobody = get(&app, &format!("{base}/engagement/nobody")).await;
    assert_eq!(nobody["totalConversations"], 0);
    assert_eq!(nobody["toolCallSuccessRate"], Value::Null);

    // Without a type, every type is searched.
    let search = get(&app, &format!("{base}/entities?entity=rust%20{tag}")).await;
    assert_eq!(search["results"].as_array().unwrap().len(), 2, "{search}");
    assert_eq!(search["results"][0]["mentionCount"], 3);
    assert_eq!(search["results"][0]["title"], format!("long-{tag}"));
    let typed = get(
        &app,
        &format!("{base}/entities?entity={tag}&entityType=concept"),
    )
    .await;
    assert_eq!(typed["results"].as_array().unwrap().len(), 1);
    let top = get(&app, &format!("{base}/entities/top/{tag}?limit=1")).await;
    assert_eq!(top["entities"][0]["entityType"], "technology");
    assert_eq!(top["entities"][0]["totalMentions"], 3);
    assert_eq!(top["entities"].as_array().unwrap().len(), 1);

    let phrases = get(&app, &format!("{base}/phrases/{tag}")).await;
    assert_eq!(phrases["phrases"][0]["phrase"], "borrow checker");
    assert_eq!(phrases["phrases"][0]["frequency"], 7);
    let anomalies = get(&app, &format!("{base}/anomalies?anomalyType={tag}")).await;
    assert_eq!(anomalies["total"], 1);
    assert_eq!(
        anomalies["anomalies"][0]["details"]["messagesPerMinute"],
        90
    );

    let admin = common::test_token("admin");
    let (status, _) = call(&app, &admin, "GET", &format!("{base}/entities"), None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn provider_accounts_have_one_default_and_their_costs() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    let provider = format!("prov-{}", uuid::Uuid::now_v7());
    let ids = ["a", "b"].map(|n| format!("{provider}-{n}"));
    for (id, default) in [(&ids[0], true), (&ids[1], false)] {
        sqlx::query(
            "INSERT INTO ai.provider_accounts (id, provider, label, secret_name, is_default, base_url)
             VALUES ($1, $2, $1, 'key-name', $3, 'https://old.example')",
        )
        .bind(id)
        .bind(&provider)
        .bind(default)
        .execute(&pool)
        .await
        .unwrap();
    }
    for (n, cost) in [0.25f64, 0.5].into_iter().enumerate() {
        sqlx::query(
            "INSERT INTO ai.account_cost_records
               (id, account_id, model, input_tokens, output_tokens, total_tokens, cost_usd)
             VALUES ($1, $2, 'm', 10, 5, 15, $3::float8::numeric)",
        )
        .bind(format!("{provider}-{n}"))
        .bind(&ids[1])
        .bind(cost)
        .execute(&pool)
        .await
        .unwrap();
    }

    let base = "/api/v1/provider-accounts";
    // `costs` used to be taken for an account id and answer 404.
    let costs = get(&app, &format!("{base}/costs")).await;
    let ours = costs
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["accountId"] == ids[1].as_str())
        .expect("costs of the account");
    assert_eq!(ours["totalCostUsd"], 0.75);
    assert_eq!(ours["totalInputTokens"], 20);
    assert_eq!(ours["totalRequests"], 2);
    let none = get(&app, &format!("{base}/costs?accountId={}", ids[0])).await;
    assert_eq!(none, json!([]));

    let path = format!("{base}/{}", ids[1]);
    let (status, made) = call(&app, &admin, "POST", &format!("{path}/set-default"), None).await;
    assert_eq!(status, StatusCode::OK, "{made}");
    let list = get(&app, &format!("{base}?provider={provider}")).await;
    let defaults: Vec<_> = list
        .as_array()
        .unwrap()
        .iter()
        .map(|a| &a["isDefault"])
        .collect();
    assert_eq!(defaults, [&json!(false), &json!(true)], "{list}");

    let put = async |body: Value| call(&app, &admin, "PUT", &path, Some(&body)).await;
    let (_, renamed) = put(json!({ "label": "Work", "status": "disabled" })).await;
    assert_eq!(renamed["label"], "Work");
    assert_eq!(renamed["baseUrl"], "https://old.example");
    let (_, cleared) = put(json!({ "baseUrl": null })).await;
    assert_eq!(cleared["baseUrl"], Value::Null);
    assert_eq!(cleared["status"], "disabled");
    let (status, _) = put(json!({ "status": "splendid" })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (status, _) = call(&app, &admin, "DELETE", &path, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    for (method, path) in [
        ("GET", path.clone()),
        ("DELETE", path.clone()),
        ("POST", format!("{path}/set-default")),
    ] {
        let (status, _) = call(&app, &admin, method, &path, None).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{method} {path}");
    }
}
