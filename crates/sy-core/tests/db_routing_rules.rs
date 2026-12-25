//! Database-backed routing rule tests: CRUD over `public.routing_rules` in
//! the dashboard's flat shape, and a dry run that really evaluates the rule.
//! Skipped unless `SY_TEST_DATABASE_URL` is set (see `common::db_state`).

#[allow(dead_code)]
mod common;

use axum::http::StatusCode;
use common::call;
use serde_json::{Value, json};
use sy_core::server::build_router;

const RULES: &str = "/api/v1/routing-rules";

#[tokio::test]
async fn rules_round_trip_and_dry_run() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let app = build_router(state);
    let admin = common::test_token("admin");

    // Create needs an action and a name; the rest has the TS defaults.
    for bad in [
        json!({ "name": "x" }),
        json!({ "actionType": "forward" }),
        json!({ "actionType": "forward", "name": "  " }),
        json!({ "actionType": "explode", "name": "x" }),
        json!({ "actionType": "forward", "name": "x", "triggerDirection": "sideways" }),
    ] {
        let (status, _) = call(&app, &admin, "POST", RULES, Some(&bad)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
    }
    let (status, bare) = call(
        &app,
        &admin,
        "POST",
        RULES,
        Some(&json!({ "name": "defaults", "actionType": "reply" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{bare}");
    assert_eq!(bare["enabled"], true);
    assert_eq!(bare["priority"], 100);
    assert_eq!(bare["triggerDirection"], "inbound");
    assert_eq!(bare["triggerPlatforms"], json!([]));
    assert_eq!(bare["description"], "");

    // What the dashboard form sends comes back field for field.
    let form = json!({
        "name": "Escalate", "description": "urgent mail", "enabled": true, "priority": 5,
        "triggerPlatforms": ["slack", "discord"], "triggerIntegrationIds": ["int-1"],
        "triggerChatIdPattern": "^C", "triggerSenderIdPattern": null,
        "triggerKeywordPattern": "urgent|down", "triggerDirection": "inbound",
        "actionType": "forward", "actionTargetIntegrationId": "int-2",
        "actionTargetChatId": "C9", "actionPersonalityId": null, "actionWebhookUrl": null,
        "actionMessageTemplate": "{{text}}",
    });
    let (status, rule) = call(&app, &admin, "POST", RULES, Some(&form)).await;
    assert_eq!(status, StatusCode::CREATED, "{rule}");
    for (key, value) in form.as_object().unwrap() {
        assert_eq!(&rule[key], value, "{key}");
    }
    assert_eq!(rule["matchCount"], 0);
    assert_eq!(rule["lastMatchedAt"], Value::Null);
    let path = format!("{RULES}/{}", rule["id"].as_str().unwrap());

    // Listed in evaluation order: the lower priority number first.
    let (status, list) = call(&app, &admin, "GET", &format!("{RULES}?limit=100"), None).await;
    assert_eq!(status, StatusCode::OK, "{list}");
    let position = |id: &Value| {
        list["rules"]
            .as_array()
            .unwrap()
            .iter()
            .position(|r| &r["id"] == id)
            .unwrap()
    };
    assert!(position(&rule["id"]) < position(&bare["id"]));
    assert!(list["total"].as_i64().unwrap() >= 2);
    let (_, disabled) = call(&app, &admin, "GET", &format!("{RULES}?enabled=false"), None).await;
    assert!(
        disabled["rules"]
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r["enabled"] == false)
    );

    // The dry run evaluates the rule instead of always matching.
    let test = format!("{path}/test");
    let (status, hit) = call(
        &app,
        &admin,
        "POST",
        &test,
        Some(&json!({ "platform": "slack", "text": "site is DOWN", "chatId": "C1" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{hit}");
    assert_eq!(hit["matched"], true);
    assert_eq!(hit["rule"]["id"], rule["id"]);
    assert!(hit.get("reason").is_none());
    for (message, reason) in [
        (
            json!({ "platform": "email", "text": "down" }),
            "platform not in allowlist",
        ),
        (
            json!({ "platform": "slack", "text": "down", "integrationId": "int-9" }),
            "integrationId not in allowlist",
        ),
        (
            json!({ "platform": "slack", "text": "down", "chatId": "D1" }),
            "chatId pattern did not match",
        ),
        (
            json!({ "platform": "slack", "text": "all fine" }),
            "keyword pattern did not match",
        ),
        (
            json!({ "platform": "slack", "text": "down", "direction": "outbound" }),
            "direction mismatch: rule=inbound",
        ),
    ] {
        let (_, miss) = call(&app, &admin, "POST", &test, Some(&message)).await;
        assert_eq!(miss["matched"], false, "{message}");
        assert_eq!(miss["reason"], reason);
    }
    let (status, _) = call(&app, &admin, "POST", &test, Some(&json!({ "text": "x" }))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Update: partial, and null clears a pattern.
    let (status, updated) = call(
        &app,
        &admin,
        "PUT",
        &path,
        Some(&json!({ "enabled": false, "triggerKeywordPattern": null, "triggerPlatforms": [] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{updated}");
    assert_eq!(updated["enabled"], false);
    assert_eq!(updated["triggerKeywordPattern"], Value::Null);
    assert_eq!(updated["triggerPlatforms"], json!([]));
    assert_eq!(updated["triggerChatIdPattern"], "^C");
    assert_eq!(updated["name"], "Escalate");
    let (_, off) = call(
        &app,
        &admin,
        "POST",
        &test,
        Some(&json!({ "platform": "slack" })),
    )
    .await;
    assert_eq!(off["reason"], "rule is disabled");

    for p in [
        path.clone(),
        format!("{RULES}/{}", bare["id"].as_str().unwrap()),
    ] {
        let (status, _) = call(&app, &admin, "DELETE", &p, None).await;
        assert_eq!(status, StatusCode::NO_CONTENT);
    }
    for (method, body) in [
        ("GET", None),
        ("DELETE", None),
        ("PUT", Some(json!({ "name": "y" }))),
    ] {
        let (status, _) = call(&app, &admin, method, &path, body.as_ref()).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{method}");
    }
}
