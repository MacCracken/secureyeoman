//! Database-backed group chat tests: channels and messages derived from
//! `integration.messages`, and no pretended sending (that a message is really
//! sent is in `db_integration_upstream.rs`). Skipped unless
//! `SY_TEST_DATABASE_URL` is set (see `common::db_state`).

#[allow(dead_code)]
mod common;

use axum::http::StatusCode;
use common::call;
use serde_json::{Value, json};
use sy_core::server::build_router;

#[tokio::test]
async fn channels_and_messages_come_from_the_stored_messages() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    let integration = format!("int-{}", uuid::Uuid::now_v7());
    sqlx::query(
        "INSERT INTO integration.integrations (id, platform, display_name, created_at, updated_at)
         VALUES ($1, 'slack', 'Team Slack', 1, 1)",
    )
    .bind(&integration)
    .execute(&pool)
    .await
    .unwrap();
    // Two messages in #a/b (an id the client must escape), one in C2.
    for (n, chat, direction, personality) in [
        (1i64, "#a/b", "inbound", None),
        (2, "#a/b", "outbound", Some("deleted-personality")),
        (3, "C2", "inbound", None),
    ] {
        sqlx::query(
            "INSERT INTO integration.messages
               (id, integration_id, platform, direction, sender_name, chat_id, text, timestamp,
                personality_id)
             VALUES ($1 || '-' || $2, $1, 'slack', $3, 'Ada', $4, 'message ' || $2, $2::bigint, $5)",
        )
        .bind(&integration)
        .bind(n.to_string())
        .bind(direction)
        .bind(chat)
        .bind(personality)
        .execute(&pool)
        .await
        .unwrap();
    }

    let channels = format!("/api/v1/group-chat/channels?integrationId={integration}");
    let (status, list) = call(&app, &admin, "GET", &channels, None).await;
    assert_eq!(status, StatusCode::OK, "{list}");
    assert_eq!(list["total"], 2);
    assert_eq!(list["channels"][0]["chatId"], "C2");
    assert_eq!(
        list["channels"][1],
        json!({
            "integrationId": integration, "chatId": "#a/b", "platform": "slack",
            "integrationName": "Team Slack", "lastMessageAt": 2, "lastMessageText": "message 2",
            "messageCount": 2, "unrepliedCount": 1,
            "personalityId": "deleted-personality", "personalityName": null,
        })
    );
    let (_, other) = call(
        &app,
        &admin,
        "GET",
        &format!("{channels}&platform=discord"),
        None,
    )
    .await;
    assert_eq!(other["total"], 0);

    let messages = format!("/api/v1/group-chat/channels/{integration}/%23a%2Fb/messages");
    let (status, thread) = call(&app, &admin, "GET", &messages, None).await;
    assert_eq!(status, StatusCode::OK, "{thread}");
    assert_eq!(thread["total"], 2);
    let first = &thread["messages"][0];
    assert_eq!(first["text"], "message 2");
    assert_eq!(first["direction"], "outbound");
    assert_eq!(first["senderName"], "Ada");
    assert_eq!(first["attachments"], json!([]));
    assert_eq!(first["personalityName"], Value::Null);
    let (_, older) = call(&app, &admin, "GET", &format!("{messages}?before=2"), None).await;
    assert_eq!(older["messages"].as_array().unwrap().len(), 1);
    assert_eq!(older["messages"][0]["text"], "message 1");
    let (status, _) = call(
        &app,
        &admin,
        "GET",
        "/api/v1/group-chat/channels/nobody/C1/messages",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Nothing here can send to Slack, so nothing claims to have sent.
    let text = json!({ "text": "hello" });
    let (status, refused) = call(&app, &admin, "POST", &messages, Some(&text)).await;
    assert_eq!(status, StatusCode::NOT_IMPLEMENTED);
    assert!(refused["error"].as_str().unwrap().contains("slack"));
    let (_, thread) = call(&app, &admin, "GET", &messages, None).await;
    assert_eq!(thread["total"], 2);

    sqlx::query("DELETE FROM integration.integrations WHERE id = $1")
        .bind(&integration)
        .execute(&pool)
        .await
        .unwrap();
}
