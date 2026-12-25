//! Database-backed conversation tests: the list with its counts, long
//! conversations, renaming, branching and export, and the backfill of
//! `004_sy_core.sql`. Skipped unless `SY_TEST_DATABASE_URL` is set (see
//! `common::db_state`).

#[allow(dead_code)]
mod common;

use axum::Router;
use axum::http::StatusCode;
use common::{authed_request as req, json, send};
use serde_json::{Value, json as j};
use sqlx::PgPool;
use sy_core::db::chat;
use sy_core::server::build_router;

struct Api {
    app: Router,
    pool: PgPool,
    token: String,
}

impl Api {
    async fn new() -> Option<Self> {
        let state = common::db_state().await?;
        Some(Self {
            pool: state.db().unwrap().clone(),
            app: build_router(state),
            token: common::test_token("operator"),
        })
    }

    async fn call(&self, method: &str, path: &str, body: Option<Value>) -> (StatusCode, Value) {
        let body = body.map(|b| b.to_string());
        let request = req(method, path, &self.token, body.as_deref());
        let (status, bytes) = send(self.app.clone(), request).await;
        let value = if bytes.is_empty() {
            Value::Null
        } else {
            json(&bytes)
        };
        (status, value)
    }

    async fn conversation(&self, title: &str, personality: Option<&str>) -> String {
        let body = j!({ "title": title, "personalityId": personality });
        let (status, row) = self.call("POST", "/api/v1/conversations", Some(body)).await;
        assert_eq!(status, StatusCode::CREATED, "{row}");
        row["id"].as_str().unwrap().to_string()
    }

    async fn say(&self, conversation: &str, role: &str, content: &str) {
        let id = uuid::Uuid::now_v7().to_string();
        let (model, tokens) = if role == "assistant" {
            (Some("model-1"), Some(12))
        } else {
            (None, None)
        };
        chat::insert_message(
            &self.pool,
            &id,
            conversation,
            role,
            content,
            model,
            model.map(|_| "ollama"),
            tokens,
        )
        .await
        .unwrap();
    }
}

fn unique(prefix: &str) -> String {
    format!("{prefix}-{}", uuid::Uuid::now_v7())
}

#[tokio::test]
async fn the_list_counts_messages_and_puts_active_chats_first() {
    let Some(api) = Api::new().await else { return };
    let (mine, other) = (unique("p"), unique("p"));
    let oldest = api.conversation("oldest", Some(&mine)).await;
    api.conversation("middle", Some(&mine)).await;
    api.conversation("newest", Some(&mine)).await;
    let foreign = api.conversation("foreign", Some(&other)).await;
    tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    api.say(&oldest, "user", "hi").await;
    api.say(&oldest, "assistant", "hello").await;

    let path = format!("/api/v1/conversations?personalityId={mine}&limit=2");
    let (status, page) = api.call("GET", &path, None).await;
    assert_eq!(status, StatusCode::OK);
    let rows = page["conversations"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(page["total"], 3, "all of them, not the page");
    assert_eq!(rows[0]["id"], oldest.as_str());
    assert_eq!(rows[0]["messageCount"], 2);
    assert!(rows[0]["updatedAt"].as_i64() > rows[0]["createdAt"].as_i64());

    let path = format!("/api/v1/conversations?personalityId={other}");
    let (_, page) = api.call("GET", &path, None).await;
    assert_eq!(page["total"], 1);
    assert_eq!(page["conversations"][0]["id"], foreign.as_str());
}

#[tokio::test]
async fn a_long_conversation_opens_at_its_newest_messages() {
    let Some(api) = Api::new().await else { return };
    let id = api.conversation("long", None).await;
    // Pairs share a millisecond; the ids order them.
    sqlx::query(
        "INSERT INTO chat.messages (id, conversation_id, role, content, created_at)
         SELECT $1 || lpad(n::text, 6, '0'), $1, 'user', 'm' || n, 1000 + n / 2
         FROM generate_series(1, 1200) n",
    )
    .bind(&id)
    .execute(&api.pool)
    .await
    .unwrap();
    let contents = |messages: &Value| -> Vec<String> {
        messages
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["content"].as_str().unwrap().to_string())
            .collect()
    };
    let expected = |from: u32, to: u32| (from..=to).map(|n| format!("m{n}")).collect::<Vec<_>>();

    let (_, opened) = api
        .call("GET", &format!("/api/v1/conversations/{id}"), None)
        .await;
    assert_eq!(contents(&opened["messages"]), expected(201, 1200));
    let path = format!("/api/v1/conversations/{id}?limit=3&offset=1000");
    let (_, earlier) = api.call("GET", &path, None).await;
    assert_eq!(contents(&earlier["messages"]), expected(198, 200));
    let path = format!("/api/v1/conversations/{id}/messages?limit=2");
    let (_, newest) = api.call("GET", &path, None).await;
    assert_eq!(contents(&newest), expected(1199, 1200));
}

#[tokio::test]
async fn a_message_carries_the_fields_the_dashboard_reads() {
    let Some(api) = Api::new().await else { return };
    let id = api.conversation("fields", None).await;
    api.say(&id, "assistant", "done").await;
    sqlx::query(
        "UPDATE chat.messages SET brain_context_json = '{\"memoriesUsed\":1}',
             creation_events_json = '[{\"tool\":\"x\"}]', tool_calls_json = '[{\"toolName\":\"y\"}]'
         WHERE conversation_id = $1",
    )
    .bind(&id)
    .execute(&api.pool)
    .await
    .unwrap();
    let path = format!("/api/v1/conversations/{id}");
    let (_, opened) = api.call("GET", &path, None).await;
    let message = &opened["messages"][0];
    assert_eq!(message["brainContext"]["memoriesUsed"], 1);
    assert_eq!(message["creationEvents"][0]["tool"], "x");
    assert_eq!(message["toolCalls"][0]["toolName"], "y");
    assert_eq!(message["tokensUsed"], 12);
}

#[tokio::test]
async fn conversations_are_renamed_and_deleted_with_their_messages() {
    let Some(api) = Api::new().await else { return };
    let id = api.conversation("before", None).await;
    api.say(&id, "user", "hi").await;
    let path = format!("/api/v1/conversations/{id}");

    let (status, row) = api
        .call("PUT", &path, Some(j!({ "title": "  after  " })))
        .await;
    assert_eq!(status, StatusCode::OK, "{row}");
    assert_eq!(row["title"], "after");
    let (_, opened) = api.call("GET", &path, None).await;
    assert_eq!(opened["title"], "after");
    let (status, _) = api.call("PUT", &path, Some(j!({ "title": " " }))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = api
        .call(
            "PUT",
            "/api/v1/conversations/none",
            Some(j!({ "title": "x" })),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let (status, _) = api.call("DELETE", &path, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(chat::count_messages(&api.pool, &id).await.unwrap(), 0);
    let (status, _) = api.call("DELETE", &path, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn a_branch_starts_with_the_messages_up_to_the_fork() {
    let Some(api) = Api::new().await else { return };
    let personality = unique("p");
    let id = api.conversation("trunk", Some(&personality)).await;
    for (role, content) in [
        ("user", "one"),
        ("assistant", "two"),
        ("user", "three"),
        ("assistant", "four"),
    ] {
        api.say(&id, role, content).await;
    }
    let path = format!("/api/v1/conversations/{id}/branch");
    let (status, branch) = api
        .call(
            "POST",
            &path,
            Some(j!({ "messageIndex": 1, "branchLabel": "try" })),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{branch}");
    assert_eq!(branch["title"], "Branch of: trunk");
    assert_eq!(branch["parentConversationId"], id.as_str());
    assert_eq!(branch["forkMessageIndex"], 1);
    assert_eq!(branch["branchLabel"], "try");
    assert_eq!(branch["messageCount"], 2);
    assert_eq!(branch["personalityId"], personality.as_str());

    let branch_id = branch["id"].as_str().unwrap();
    let copied = chat::all_messages(&api.pool, branch_id).await.unwrap();
    let original = chat::all_messages(&api.pool, &id).await.unwrap();
    assert_eq!(copied.len(), 2);
    assert_eq!(original.len(), 4, "the original keeps its messages");
    for (copy, message) in copied.iter().zip(&original) {
        assert_ne!(copy.id, message.id);
        assert_eq!(copy.content, message.content);
        assert_eq!(copy.model, message.model);
        assert_eq!(copy.tokens_used, message.tokens_used);
        assert_eq!(copy.created_at, message.created_at);
    }

    for bad in [
        j!({ "messageIndex": 4 }),
        j!({ "messageIndex": -1 }),
        j!({ "messageIndex": "1" }),
        j!({}),
    ] {
        let (status, _) = api.call("POST", &path, Some(bad.clone())).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
    }
    let (status, _) = api
        .call(
            "POST",
            "/api/v1/conversations/none/branch",
            Some(j!({ "messageIndex": 0 })),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // The tree is the same from every one of its conversations.
    let (_, grandchild) = api
        .call(
            "POST",
            &format!("/api/v1/conversations/{branch_id}/branch"),
            Some(j!({ "messageIndex": 0, "title": "leaf" })),
        )
        .await;
    sqlx::query(
        "INSERT INTO training.conversation_quality (conversation_id, quality_score) VALUES ($1, 0.75)",
    )
    .bind(branch_id)
    .execute(&api.pool)
    .await
    .unwrap();
    let leaf = grandchild["id"].as_str().unwrap();
    for from in [id.as_str(), branch_id, leaf] {
        let path = format!("/api/v1/conversations/{from}/tree");
        let (status, root) = api.call("GET", &path, None).await;
        assert_eq!(status, StatusCode::OK, "{root}");
        assert_eq!(root["conversationId"], id.as_str());
        assert_eq!(root["messageCount"], 4);
        let child = &root["children"][0];
        assert_eq!(child["conversationId"], branch_id);
        assert_eq!(child["forkMessageIndex"], 1);
        assert_eq!(child["branchLabel"], "try");
        assert_eq!(child["qualityScore"], 0.75);
        assert_eq!(child["children"][0]["conversationId"], leaf);
        assert_eq!(child["children"][0]["title"], "leaf");
        assert_eq!(child["children"][0]["children"], j!([]));
    }
    let (status, _) = api
        .call("GET", "/api/v1/conversations/none/tree", None)
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn a_conversation_is_exported_as_a_file() {
    let Some(api) = Api::new().await else { return };
    let id = api.conversation("Q3 \"plan\"", None).await;
    api.say(&id, "user", "When?").await;
    api.say(&id, "assistant", "Größe: Montag").await;

    let export = async |format: &str| {
        let path = format!("/api/v1/conversations/{id}/export{format}");
        let request = req("GET", &path, &api.token, None);
        let response = tower::ServiceExt::oneshot(api.app.clone(), request)
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK, "{format}");
        let header = |name: &str| response.headers()[name].to_str().unwrap().to_string();
        let headers = (header("content-type"), header("content-disposition"));
        let body = http_body_util::BodyExt::collect(response.into_body())
            .await
            .unwrap()
            .to_bytes();
        (
            headers.0,
            headers.1,
            String::from_utf8(body.to_vec()).unwrap(),
        )
    };

    let (content_type, disposition, text) = export("").await;
    assert_eq!(content_type, "text/markdown; charset=utf-8");
    assert_eq!(disposition, "attachment; filename=\"Q3__plan_.md\"");
    assert!(text.starts_with("# Q3 \"plan\"\n\n*Exported "));
    assert!(text.contains("### User\n\nWhen?\n\n---\n"));
    assert!(text.contains("### Assistant\n*Model: model-1*\n\nGröße: Montag\n"));

    let (content_type, _, text) = export("?format=text").await;
    assert_eq!(content_type, "text/plain; charset=utf-8");
    assert_eq!(
        text,
        "Q3 \"plan\"\n=========\n\n[User]\nWhen?\n\n[Assistant]\nGröße: Montag\n\n"
    );

    let (_, disposition, text) = export("?format=json").await;
    assert!(disposition.ends_with(".json\""));
    let exported = json(text.as_bytes());
    assert_eq!(exported["id"], id.as_str());
    assert_eq!(exported["messageCount"], 2);
    assert_eq!(exported["messages"][1]["tokensUsed"], 12);

    let path = format!("/api/v1/conversations/{id}/export?format=pdf");
    let (status, _) = api.call("GET", &path, None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = api
        .call("GET", "/api/v1/conversations/none/export", None)
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn the_migration_repairs_counts_and_leaves_right_ones_alone() {
    let Some(api) = Api::new().await else { return };
    let (stale, right) = (unique("stale"), unique("right"));
    for (id, count) in [(&stale, 0), (&right, 1)] {
        sqlx::query(
            "INSERT INTO chat.conversations (id, title, message_count, created_at, updated_at)
             VALUES ($1, 'old', $2, 100, 100)",
        )
        .bind(id)
        .bind(count)
        .execute(&api.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO chat.messages (id, conversation_id, role, content, created_at)
             SELECT $1 || n, $1, 'user', 'hi', 200 + n FROM generate_series(1, $2) n",
        )
        .bind(id)
        .bind(if count == 0 { 3 } else { 1 })
        .execute(&api.pool)
        .await
        .unwrap();
    }
    // A run that failed later in the file is repeated from the top.
    for _ in 0..2 {
        sqlx::raw_sql(common::migration_section("Chat"))
            .execute(&api.pool)
            .await
            .unwrap();
        for (id, count, updated_at) in [(&stale, 3, 203), (&right, 1, 100)] {
            let row = chat::get_conversation(&api.pool, id, "default")
                .await
                .unwrap()
                .unwrap();
            assert_eq!((row.message_count, row.updated_at), (count, updated_at));
        }
    }
}
