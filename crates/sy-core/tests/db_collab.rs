//! Database-backed tests of editing a text together over `/ws/collab`, against
//! the shipped schema. Skipped unless `SY_TEST_DATABASE_URL` is set (see
//! `common::db_state`).

#[allow(dead_code)]
mod common;

use std::net::SocketAddr;
use std::time::Duration;

use axum::http::StatusCode;
use common::ws::{
    close_code, handshake, protocol, read_frame, send_frame, serve, skip, stays_quiet, until_closed,
};
use serde_json::{Value, json};
use sqlx::PgPool;
use sy_core::collab::{Document, read_known};
use sy_core::server::build_router;
use sy_core::state::AppState;
use tokio::net::TcpStream;
use tokio::time::{sleep, timeout};

/// The first two bytes of a message.
const STEP1: [u8; 2] = [0, 0];
const STEP2: [u8; 2] = [0, 1];
const UPDATE: [u8; 2] = [0, 2];

/// Somebody at the editor of the dashboard: it keeps a copy of the document and
/// sends the whole state after an edit.
struct Client {
    stream: TcpStream,
    document: Document,
}

impl Client {
    /// Connect, and read what a client is greeted with.
    async fn join(addr: SocketAddr, doc_id: &str, token: &str) -> Self {
        // As `encodeURIComponent` makes it.
        let path = format!("/ws/collab/{}", doc_id.replace(':', "%3A"));
        let (head, mut stream) = handshake(addr, &path, Some(&protocol(token))).await;
        assert!(head.starts_with("http/1.1 101"), "{head}");
        let (_, step1) = read_frame(&mut stream).await;
        assert_eq!(step1[..2], STEP1, "expected a state vector: {step1:?}");
        let (_, step2) = read_frame(&mut stream).await;
        assert_eq!(step2[..2], STEP2, "expected the document: {step2:?}");
        let document = Document::read(text_name(doc_id), &step2[2..]).expect("a document");
        assert_eq!(document.state_vector(), step1[2..]);
        let mut client = Self { stream, document };
        // Everybody is told who else is there as they come.
        client.presence().await;
        client
    }

    fn text(&self) -> String {
        self.document.text().expect("a text")
    }

    async fn send(&mut self, kind: &[u8], payload: &[u8]) {
        let message = [kind, payload].concat();
        // The server may have hung up in the middle of a large one.
        let _ = send_frame(&mut self.stream, 0x2, &message).await;
    }

    async fn edit(&mut self, text: &str) {
        self.document.replace_text(text);
        self.send(&UPDATE, &self.document.state()).await;
    }

    /// The next message that is not a ping.
    async fn next(&mut self) -> Vec<u8> {
        loop {
            match read_frame(&mut self.stream).await {
                (0x2, message) => return message,
                (0x9, _) => {}
                (opcode, payload) => panic!("unexpected frame {opcode:#x}: {payload:?}"),
            }
        }
    }

    /// Who else is there, by name.
    async fn presence(&mut self) -> Vec<String> {
        let message = self.next().await;
        assert_eq!(message[0], 1, "expected an awareness message");
        let message = common::json(&message[1..]);
        assert_eq!(message["type"], "awareness");
        let users = message["users"].as_array().unwrap();
        for user in users {
            assert!(user["clientId"].as_str().unwrap().starts_with("collab_"));
            assert!(user["color"].as_str().unwrap().starts_with('#'));
        }
        let names = users.iter().map(|user| user["name"].as_str().unwrap());
        names.map(str::to_owned).collect()
    }

    /// Take edits of others until the text is as `expected`.
    async fn sees(&mut self, expected: impl Fn(&str) -> bool) {
        let seen = timeout(Duration::from_secs(20), async {
            while !expected(&self.text()) {
                // Not `read_frame`, which waits for five seconds at most.
                self.stream.readable().await.unwrap();
                let message = self.next().await;
                if message[..2] == UPDATE
                    && let Some(merged) = self.document.merge(&message[2..]).unwrap()
                {
                    self.document = merged;
                }
            }
        });
        if seen.await.is_err() {
            panic!("the text stayed {:?}", self.text());
        }
    }
}

fn text_name(doc_id: &str) -> &'static str {
    match doc_id.split_once(':') {
        Some(("personality", _)) => "systemPrompt",
        _ => "instructions",
    }
}

async fn create(state: &AppState, path: &str, key: &str, body: &Value) -> String {
    let app = build_router(state.clone());
    let admin = common::test_token("admin");
    let (status, answer) = common::call(&app, &admin, "POST", path, Some(body)).await;
    assert_eq!(status, StatusCode::CREATED, "{answer}");
    answer[key]["id"].as_str().expect("an id").to_owned()
}

/// The document of a new personality with this system prompt.
async fn personality(state: &AppState, prompt: &str) -> String {
    let body = json!({ "name": "Collab", "systemPrompt": prompt });
    let path = "/api/v1/soul/personalities";
    format!(
        "personality:{}",
        create(state, path, "personality", &body).await
    )
}

async fn stored(pool: &PgPool, doc_id: &str) -> Document {
    let state: Vec<u8> = sqlx::query_scalar("SELECT state FROM soul.collab_docs WHERE doc_id = $1")
        .bind(doc_id)
        .fetch_one(pool)
        .await
        .unwrap();
    Document::read(text_name(doc_id), &state).expect("a document")
}

/// Wait until the stored text is as `expected`.
async fn saved(pool: &PgPool, doc_id: &str, expected: impl Fn(&str) -> bool) {
    for _ in 0..200 {
        if expected(&stored(pool, doc_id).await.text().unwrap()) {
            return;
        }
        sleep(Duration::from_millis(100)).await;
    }
    let text = stored(pool, doc_id).await.text();
    panic!("the stored text stayed {text:?}");
}

/// Replace the stored document behind the server's back.
async fn store(pool: &PgPool, doc_id: &str, state: &[u8]) {
    sqlx::query("UPDATE soul.collab_docs SET state = $2, updated_at = $3 WHERE doc_id = $1")
        .bind(doc_id)
        .bind(state)
        .bind(chrono::Utc::now().timestamp_millis())
        .execute(pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn a_document_outlives_those_who_edit_it() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let addr = serve(state.clone()).await;
    let operator = common::test_token("operator");
    let doc_id = personality(&state, "Be kind 🙂.").await;

    let mut alice = Client::join(addr, &doc_id, &operator).await;
    assert_eq!(alice.text(), "Be kind 🙂.");
    // What the dashboard starts from, so that it can merge with this one.
    let seed = Document::seed("systemPrompt", "Be kind 🙂.");
    assert_eq!(alice.document, seed);
    alice.edit("Be kind and brief.").await;
    // Saved while she is still at it.
    saved(&pool, &doc_id, |text| text == "Be kind and brief.").await;
    alice.edit("Be brief.").await;
    // An answer means that the edit before it has arrived.
    alice.send(&STEP1, &[0]).await;
    alice.next().await;
    drop(alice);
    saved(&pool, &doc_id, |text| text == "Be brief.").await;

    let bob = Client::join(addr, &doc_id, &operator).await;
    assert_eq!(bob.text(), "Be brief.");
    drop(bob);

    // Nobody has it open: the server keeps no copy, but reads it again.
    let mut elsewhere = stored(&pool, &doc_id).await;
    elsewhere.replace_text("Be loud.");
    store(&pool, &doc_id, &elsewhere.state()).await;
    let read_again = timeout(Duration::from_secs(10), async {
        while Client::join(addr, &doc_id, &operator).await.text() != "Be loud." {
            sleep(Duration::from_millis(100)).await;
        }
    });
    assert!(read_again.await.is_ok(), "the document stayed in memory");
}

#[tokio::test]
async fn edits_reach_the_others_and_not_their_author() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let addr = serve(state.clone()).await;
    let operator = common::test_token("operator");
    let body = json!({ "name": "Collab", "description": "d", "instructions": "One" });
    let skill = create(&state, "/api/v1/soul/skills", "skill", &body).await;
    let doc_id = format!("skill:{skill}");

    let mut alice = Client::join(addr, &doc_id, &operator).await;
    let mut bob = Client::join(addr, &doc_id, &operator).await;
    alice.presence().await;
    assert_eq!((alice.text(), bob.text()), ("One".into(), "One".into()));

    alice.edit("Two").await;
    let message = bob.next().await;
    assert_eq!(message[..2], UPDATE);
    // A whole state, which is what the dashboard tells its document by.
    let received = Document::read("instructions", &message[2..]).expect("a whole document");
    assert_eq!(received, alice.document);
    // Nothing new is not passed on.
    alice.send(&UPDATE, &alice.document.state()).await;
    assert!(stays_quiet(&mut bob.stream).await);
    assert!(
        stays_quiet(&mut alice.stream).await,
        "her own edit came back"
    );

    // Two edits at the same time are both kept.
    let mut other = received.clone();
    other.replace_text("Bob's. ");
    bob.document = other;
    alice.document.replace_text("Alice's. ");
    alice.send(&UPDATE, &alice.document.state()).await;
    bob.send(&UPDATE, &bob.document.state()).await;
    let both = |text: &str| text.contains("Alice's. ") && text.contains("Bob's. ");
    alice.sees(both).await;
    bob.sees(both).await;
    assert_eq!(alice.text(), bob.text());

    // Whoever asks gets what they are missing.
    alice.send(&STEP1, &received.state_vector()).await;
    let answer = alice.next().await;
    assert_eq!(answer[..2], STEP2);
    let known = read_known(&received.state_vector()).unwrap();
    assert_eq!(answer[2..], alice.document.missing_from(&known));
    let whole = received.merge(&answer[2..]).unwrap().unwrap();
    assert_eq!(whole.text().unwrap(), alice.text());

    // Awareness is passed on as it is, unless it is too large; garbage is not,
    // and does no harm.
    alice.send(&[1], &[b'x'; 16 * 1024]).await;
    alice.send(&[1], b"cursor at 5").await;
    alice.send(&UPDATE, b"garbage").await;
    alice.send(&[7], b"garbage").await;
    assert_eq!(bob.next().await, b"\x01cursor at 5");
    assert!(stays_quiet(&mut bob.stream).await);
    assert!(stays_quiet(&mut alice.stream).await);
}

#[tokio::test]
async fn the_others_are_shown_by_name() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let addr = serve(state.clone()).await;
    let doc_id = personality(&state, "Hello").await;
    let id = uuid::Uuid::now_v7().to_string();
    sqlx::query(
        "INSERT INTO auth.users (id, email, display_name, created_at, updated_at)
         VALUES ($1, $1 || '@example.com', 'Alice', 0, 0)",
    )
    .bind(&id)
    .execute(&pool)
    .await
    .unwrap();

    let path = format!("/ws/collab/{doc_id}");
    let admin = protocol(&common::test_token("admin"));
    let (_, stream) = handshake(addr, &path, Some(&admin)).await;
    let document = Document::seed("systemPrompt", "Hello");
    let mut admin = Client { stream, document };
    admin.next().await;
    admin.next().await;
    // Not the client itself: the dashboard shows these as "also editing this".
    assert_eq!(admin.presence().await, Vec::<String>::new());

    let alice = common::test_token_for(&id, "operator");
    let alice = Client::join(addr, &doc_id, &alice).await;
    assert_eq!(admin.presence().await, ["Alice"]);
    let _other = Client::join(addr, &doc_id, &common::test_token("operator")).await;
    assert_eq!(admin.presence().await, ["Alice", "User"]);
    drop(alice);
    assert_eq!(admin.presence().await, ["User"]);
}

#[tokio::test]
async fn two_servers_over_one_database_keep_each_others_edits() {
    let (Some(one), Some(two)) = (common::db_state().await, common::db_state().await) else {
        return;
    };
    let pool = one.db().unwrap().clone();
    let operator = common::test_token("operator");
    let doc_id = personality(&one, "Start").await;
    let (one, two) = (serve(one).await, serve(two).await);

    let mut alice = Client::join(one, &doc_id, &operator).await;
    let mut bob = Client::join(two, &doc_id, &operator).await;
    alice.edit("Alice's. ").await;
    saved(&pool, &doc_id, |text| text == "Alice's. ").await;
    // His server has not seen that when he types.
    bob.edit("Bob's. ").await;
    let both = |text: &str| text.contains("Alice's. ") && text.contains("Bob's. ");
    saved(&pool, &doc_id, both).await;
    bob.sees(both).await;
    // And hers learns about it when it saves next.
    alice.edit("Alice's. Really.").await;
    let both = |text: &str| text.contains("Really.") && text.contains("Bob's. ");
    alice.sees(both).await;
    saved(&pool, &doc_id, both).await;
    drop((alice, bob));
    let carol = Client::join(two, &doc_id, &operator).await;
    assert!(carol.text().contains("Bob's. "), "{}", carol.text());
}

#[tokio::test]
async fn a_text_that_was_changed_elsewhere_is_not_undone() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let addr = serve(state.clone()).await;
    let app = build_router(state.clone());
    let operator = common::test_token("operator");
    let doc_id = personality(&state, "First").await;
    let update = async |prompt: &str| {
        let id = doc_id.strip_prefix("personality:").unwrap();
        let path = format!("/api/v1/soul/personalities/{id}");
        let body = json!({ "systemPrompt": prompt });
        let (status, answer) = common::call(&app, &operator, "PUT", &path, Some(&body)).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
    };
    /// Read again: not from the room of somebody who is just leaving.
    async fn reopened(state: &AppState, doc_id: &str) -> Document {
        let addr = serve(common::test_state().with_db(state.db().unwrap().clone())).await;
        let client = Client::join(addr, doc_id, &common::test_token("operator")).await;
        client.document
    }

    let mut alice = Client::join(addr, &doc_id, &operator).await;
    alice.edit("Draft").await;
    saved(&pool, &doc_id, |text| text == "Draft").await;
    // Not saved as the system prompt yet, and still there next time.
    assert_eq!(reopened(&state, &doc_id).await.text().unwrap(), "Draft");

    // Saving it changes nothing about the document.
    update("Draft").await;
    assert_eq!(reopened(&state, &doc_id).await, alice.document);

    drop(alice);
    update("From a tool").await;
    let opened = reopened(&state, &doc_id).await;
    assert_eq!(opened.text().unwrap(), "From a tool");
    // One edit, that the next one to open it gets as well.
    assert_eq!(reopened(&state, &doc_id).await, opened);
}

#[tokio::test]
async fn documents_of_the_ts_gateway_are_taken_over() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let addr = serve(state.clone()).await;
    let operator = common::test_token("operator");
    // Two clients edited "Be kind 🙂 and brief", as yjs 13.6.31 encodes it.
    let kindly = "02020300c401060107026c79840113012102010004010c73797374656d50726f6d7074\
                  074265206b696e648401060f20f09f998220616e6420627269656600";
    // The gateway also stored documents without any text.
    for (hex, text) in [(kindly, "Be kindly 🙂 and brief!"), ("0000", "The prompt")] {
        let state_bytes: Vec<u8> = (0..hex.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
            .collect();
        let doc_id = personality(&state, "The prompt").await;
        sqlx::query("INSERT INTO soul.collab_docs (doc_id, state, updated_at) VALUES ($1, $2, $3)")
            .bind(&doc_id)
            .bind(&state_bytes)
            .bind(chrono::Utc::now().timestamp_millis())
            .execute(&pool)
            .await
            .unwrap();
        let mut client = Client::join(addr, &doc_id, &operator).await;
        assert_eq!(client.text(), text);
        client.edit("Now here").await;
        saved(&pool, &doc_id, |text| text == "Now here").await;
    }
}

/// The state of a document that says "Short.", after somebody typed 65,000
/// characters, each in front of the one before, and deleted them again: more
/// than the 768 KiB a document may grow to.
fn much_edited() -> Vec<u8> {
    fn uint(out: &mut Vec<u8>, mut value: u64) {
        while value >= 0x80 {
            out.push(value as u8 | 0x80);
            value >>= 7;
        }
        out.push(value as u8);
    }
    let (client, typed) = ((1 << 53) - 1, 65_000);
    let mut state = vec![1];
    uint(&mut state, typed);
    uint(&mut state, client);
    state.extend(b"\x00\x04\x01\x0csystemPrompt\x01x");
    for before in 0..typed - 1 {
        state.push(0x44);
        uint(&mut state, client);
        uint(&mut state, before);
        state.extend(b"\x01x");
    }
    state.push(0);
    let mut document = Document::read("systemPrompt", &state).expect("a document");
    document.replace_text("Short.");
    let state = document.state();
    assert!(state.len() > 768 * 1024, "{}", state.len());
    state
}

#[tokio::test]
async fn a_document_that_was_edited_a_lot_can_still_be_edited() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let addr = serve(state.clone()).await;
    let operator = common::test_token("operator");
    let doc_id = personality(&state, "The prompt").await;
    sqlx::query("INSERT INTO soul.collab_docs (doc_id, state, updated_at) VALUES ($1, $2, $3)")
        .bind(&doc_id)
        .bind(much_edited())
        .bind(chrono::Utc::now().timestamp_millis())
        .execute(&pool)
        .await
        .unwrap();

    // What was typed is still there, though it is not the prompt yet.
    let mut alice = Client::join(addr, &doc_id, &operator).await;
    assert_eq!(alice.text(), "Short.");
    assert!(alice.document.state().len() < 1024, "with all its history");
    assert_eq!(stored(&pool, &doc_id).await, alice.document);
    alice.edit("Short and good.").await;
    saved(&pool, &doc_id, |text| text == "Short and good.").await;
}

#[tokio::test]
async fn a_document_that_another_server_started_over_is_taken_from_there() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let addr = serve(state.clone()).await;
    let operator = common::test_token("operator");
    let doc_id = personality(&state, "Old").await;
    let mut alice = Client::join(addr, &doc_id, &operator).await;
    let new = Document::seed("systemPrompt", "New");
    store(&pool, &doc_id, &new.state()).await;

    alice.edit("Old and older").await;
    alice.stream.readable().await.unwrap();
    let message = alice.next().await;
    assert_eq!(message[..2], UPDATE);
    alice.document = Document::read("systemPrompt", &message[2..]).unwrap();
    assert_eq!(alice.document, new);
    // And that is what is edited from then on.
    alice.edit("Newer").await;
    saved(&pool, &doc_id, |text| text == "Newer").await;
}

#[tokio::test]
async fn an_edit_that_could_not_be_saved_is_saved_later() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let addr = serve(state.clone()).await;
    let doc_id = personality(&state, "First").await;
    let mut alice = Client::join(addr, &doc_id, &common::test_token("operator")).await;
    store(&pool, &doc_id, b"garbage").await;
    alice.edit("Second").await;
    drop(alice);
    // It is tried right away, as everybody has left.
    sleep(Duration::from_secs(1)).await;
    sqlx::query("DELETE FROM soul.collab_docs WHERE doc_id = $1 AND state = $2")
        .bind(&doc_id)
        .bind(&b"garbage"[..])
        .execute(&pool)
        .await
        .unwrap();
    skip(11).await;
    let again = async {
        while sqlx::query("SELECT 1 FROM soul.collab_docs WHERE doc_id = $1")
            .bind(&doc_id)
            .fetch_optional(&pool)
            .await
            .unwrap()
            .is_none()
        {
            sleep(Duration::from_millis(100)).await;
        }
    };
    let again = timeout(Duration::from_secs(5), again).await;
    assert!(again.is_ok(), "the edit is lost");
    saved(&pool, &doc_id, |text| text == "Second").await;
}

#[tokio::test]
async fn a_client_with_another_document_gets_the_one_that_is_edited() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let addr = serve(state.clone()).await;
    let operator = common::test_token("operator");
    let doc_id = personality(&state, "What is there").await;
    let mut alice = Client::join(addr, &doc_id, &operator).await;
    let mut bob = Client::join(addr, &doc_id, &operator).await;
    alice.presence().await;

    // He has an old copy of the text, and started from that.
    let old = Document::seed("systemPrompt", "What was there");
    bob.send(&UPDATE, &old.state()).await;
    let answer = bob.next().await;
    assert_eq!(answer[..2], STEP2);
    let answer = Document::read("systemPrompt", &answer[2..]).unwrap();
    assert_eq!(answer, alice.document);
    assert!(
        stays_quiet(&mut alice.stream).await,
        "his text was appended"
    );
}

#[tokio::test]
async fn only_texts_that_exist_can_be_edited() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let addr = serve(state.clone()).await;
    let doc_id = personality(&state, "Mine").await;
    let missing = format!("skill:{}", uuid::Uuid::now_v7());
    // An id has one spelling, or one text would have two documents.
    let shouted = doc_id.to_uppercase().replace("PERSONALITY", "personality");
    for (doc_id, role, code) in [
        (&missing, "admin", 4404),
        (&shouted, "admin", 4400),
        (&doc_id, "viewer", 4403),
        (&doc_id, "auditor", 4403),
    ] {
        let token = protocol(&common::test_token(role));
        let path = format!("/ws/collab/{doc_id}");
        let (_, mut stream) = handshake(addr, &path, Some(&token)).await;
        assert_eq!(close_code(&mut stream).await, code, "{doc_id} as {role}");
    }
    let rows: i64 =
        sqlx::query_scalar("SELECT count(*) FROM soul.collab_docs WHERE doc_id = ANY($1)")
            .bind([missing, shouted, doc_id.clone()])
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(rows, 0, "a refused client left a document behind");

    // One that cannot be read is refused, and left as it is.
    let garbage = b"garbage".to_vec();
    sqlx::query("INSERT INTO soul.collab_docs (doc_id, state, updated_at) VALUES ($1, $2, 0)")
        .bind(&doc_id)
        .bind(&garbage)
        .execute(&pool)
        .await
        .unwrap();
    let token = protocol(&common::test_token("operator"));
    let path = format!("/ws/collab/{doc_id}");
    let (_, mut stream) = handshake(addr, &path, Some(&token)).await;
    assert_eq!(close_code(&mut stream).await, 1011);
    let left: Vec<u8> = sqlx::query_scalar("SELECT state FROM soul.collab_docs WHERE doc_id = $1")
        .bind(&doc_id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(left, garbage);
}

#[tokio::test]
async fn messages_and_documents_have_a_largest_size() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let addr = serve(state.clone()).await;
    let operator = common::test_token("operator");
    let doc_id = personality(&state, "Small").await;
    let mut alice = Client::join(addr, &doc_id, &operator).await;

    // More than a message may have: 1 MiB.
    let mut mallory = Client::join(addr, &doc_id, &operator).await;
    alice.presence().await;
    mallory.edit(&"x".repeat(1024 * 1024)).await;
    until_closed(mallory.stream).await;
    alice.presence().await;

    // A message may be that large, but the document may not.
    let mut mallory = Client::join(addr, &doc_id, &operator).await;
    alice.presence().await;
    mallory.edit(&"x".repeat(800 * 1024)).await;
    assert_eq!(close_code(&mut mallory.stream).await, 1009);
    alice.presence().await;

    alice.edit("Still small").await;
    let bob = Client::join(addr, &doc_id, &operator).await;
    assert_eq!(bob.text(), "Still small");
}

#[tokio::test]
async fn a_document_takes_so_many_clients() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let addr = serve(state.clone()).await;
    let token = common::test_token_for("crowd", "operator");
    let doc_id = personality(&state, "Crowded").await;
    let mut crowd = Vec::new();
    for _ in 0..32 {
        crowd.push(Client::join(addr, &doc_id, &token).await);
    }
    let path = format!("/ws/collab/{doc_id}");
    let (_, mut refused) = handshake(addr, &path, Some(&protocol(&token))).await;
    assert_eq!(close_code(&mut refused).await, 1013);
    // Another document is not affected, and a place that is left can be taken.
    Client::join(addr, &personality(&state, "Empty").await, &token).await;
    drop(crowd.pop());
    let admitted = timeout(Duration::from_secs(10), async {
        loop {
            let (_, mut stream) = handshake(addr, &path, Some(&protocol(&token))).await;
            if read_frame(&mut stream).await.0 == 0x2 {
                break;
            }
        }
    });
    assert!(admitted.await.is_ok(), "the place was not given back");
}

#[tokio::test]
async fn a_server_opens_so_many_documents() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let addr = serve(state).await;
    let ids: Vec<String> = sqlx::query_scalar(
        "INSERT INTO soul.personalities (id, name, created_at, updated_at)
         SELECT gen_random_uuid()::text, 'Collab', 0, 0 FROM generate_series(1, 257)
         RETURNING id",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    let mut open = Vec::new();
    for (i, id) in ids.iter().take(256).enumerate() {
        // Nobody may have that many connections.
        let token = common::test_token_for(&format!("reader-{}", i % 4), "operator");
        open.push(Client::join(addr, &format!("personality:{id}"), &token).await);
    }
    let token = common::test_token_for("late", "operator");
    let (last, first) = (format!("personality:{}", ids[256]), &ids[0]);
    let path = format!("/ws/collab/{last}");
    let (_, mut refused) = handshake(addr, &path, Some(&protocol(&token))).await;
    assert_eq!(close_code(&mut refused).await, 1013);
    // Joining one that is open is no problem.
    Client::join(addr, &format!("personality:{first}"), &token).await;
    drop(open.pop());
    let admitted = timeout(Duration::from_secs(10), async {
        loop {
            let (_, mut stream) = handshake(addr, &path, Some(&protocol(&token))).await;
            if read_frame(&mut stream).await.0 == 0x2 {
                break;
            }
        }
    });
    assert!(admitted.await.is_ok(), "no document was let go of");

    // So many would slow down the tests that list them.
    sqlx::query("DELETE FROM soul.personalities WHERE id = ANY($1)")
        .bind(&ids)
        .execute(&pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn logging_out_ends_editing() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let app = build_router(state.clone());
    let addr = serve(state.clone()).await;
    let doc_id = personality(&state, "Secret").await;
    let token = common::test_token("operator");
    let alice = Client::join(addr, &doc_id, &token).await;
    let logout = common::authed_post("/api/v1/auth/logout", &token, "{}");
    let (status, _) = common::send(app, logout).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    skip(31).await;
    until_closed(alice.stream).await;
}
