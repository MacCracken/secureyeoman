//! Database-backed brain tests: knowledge-base documents on the shipped
//! `brain.documents` (text learned as `document:{id}:chunk{n}` knowledge) and
//! the pgvector store over the memories' and knowledge entries' `embedding`
//! columns. Skipped unless `SY_TEST_DATABASE_URL` is set (see
//! `common::db_state`).

#[allow(dead_code)]
mod common;

use axum::Router;
use axum::http::StatusCode;
use common::{authed_request as req, json, send};
use serde_json::Value;
use sy_core::brain::embedding::{EmbedResult, EmbeddingProvider};
use sy_core::brain::manager::{BrainConfig, BrainManager};
use sy_core::brain::pg_vector::{EMBEDDING_DIMENSIONS, PgVectorStore};
use sy_core::brain::vector::{EntryKind, VectorError, VectorStore};
use sy_core::server::build_router;

async fn call(
    app: &Router,
    token: &str,
    method: &str,
    path: &str,
    body: Option<&str>,
) -> (StatusCode, Value) {
    let (status, bytes) = send(app.clone(), req(method, path, token, body)).await;
    let value = if bytes.is_empty() {
        Value::Null
    } else {
        json(&bytes)
    };
    (status, value)
}

async fn chunk_sizes(pool: &sqlx::PgPool, doc_id: &str) -> Vec<i32> {
    sqlx::query_scalar(
        "SELECT octet_length(content) FROM brain.knowledge
         WHERE starts_with(source, $1) ORDER BY source",
    )
    .bind(format!("document:{doc_id}:"))
    .fetch_all(pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn an_expired_memory_is_deleted_and_the_others_stay() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let tag = uuid::Uuid::now_v7().simple().to_string();
    for (name, expires_at) in [
        ("past", Some(1_i64)),
        ("future", Some(i64::MAX)),
        ("never", None),
    ] {
        sqlx::query(
            "INSERT INTO brain.memories (id, type, content, source, expires_at, created_at, updated_at)
             VALUES ($1, 'episodic', $1, 'test', $2, 1, 1)",
        )
        .bind(format!("{tag}-{name}"))
        .bind(expires_at)
        .execute(&pool)
        .await
        .unwrap();
    }
    assert!(
        sy_core::db::brain::delete_expired_memories(&pool)
            .await
            .unwrap()
            >= 1
    );
    let left: Vec<String> =
        sqlx::query_scalar("SELECT id FROM brain.memories WHERE id LIKE $1 || '-%' ORDER BY id")
            .bind(&tag)
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(left, [format!("{tag}-future"), format!("{tag}-never")]);
}

#[tokio::test]
async fn text_documents_are_learned_listed_and_deleted_with_their_chunks() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");

    let title = format!("Runbook {}", uuid::Uuid::now_v7());
    let body = serde_json::json!({
        "title": title,
        "text": "Restart the ingest worker first.\n\nThen drain the queue.",
        "visibility": "shared",
    })
    .to_string();
    let (status, created) = call(
        &app,
        &admin,
        "POST",
        "/api/v1/brain/documents/ingest-text",
        Some(&body),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    let doc = &created["document"];
    assert_eq!(doc["status"], "ready");
    assert_eq!(doc["format"], "txt");
    assert_eq!(doc["visibility"], "shared");
    assert_eq!(doc["trustScore"], 0.5);
    assert!(doc["chunkCount"].as_i64().unwrap() >= 1);
    let id = doc["id"].as_str().unwrap().to_string();
    assert!(!chunk_sizes(&pool, &id).await.is_empty());

    // Listed, filtered by visibility; fetched by id.
    let (status, list) = call(
        &app,
        &admin,
        "GET",
        "/api/v1/brain/documents?visibility=shared",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        list["documents"]
            .as_array()
            .unwrap()
            .iter()
            .any(|d| d["id"] == id.as_str())
    );
    assert!(list["total"].as_i64().unwrap() >= 1);
    let (_, private) = call(
        &app,
        &admin,
        "GET",
        "/api/v1/brain/documents?visibility=private",
        None,
    )
    .await;
    assert!(
        !private["documents"]
            .as_array()
            .unwrap()
            .iter()
            .any(|d| d["id"] == id.as_str())
    );
    let path = format!("/api/v1/brain/documents/{id}");
    let (status, got) = call(&app, &admin, "GET", &path, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(got["document"]["title"], title.as_str());

    // Long multi-byte text is split to fit, never inside a character.
    let long = serde_json::json!({ "title": "accents", "text": "é".repeat(5_000) }).to_string();
    let (status, accents) = call(
        &app,
        &admin,
        "POST",
        "/api/v1/brain/documents/ingest-text",
        Some(&long),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{accents}");
    let accents_id = accents["document"]["id"].as_str().unwrap().to_string();
    let sizes = chunk_sizes(&pool, &accents_id).await;
    assert!(
        sizes.len() >= 4,
        "10,000 bytes in pieces of at most 3,200: {sizes:?}"
    );
    assert!(sizes.iter().all(|&n| n <= 3_200 && n % 2 == 0), "{sizes:?}");

    // Delete removes the document and its chunks.
    for doc_id in [&id, &accents_id] {
        let path = format!("/api/v1/brain/documents/{doc_id}");
        let (status, _) = call(&app, &admin, "DELETE", &path, None).await;
        assert_eq!(status, StatusCode::NO_CONTENT);
        assert!(chunk_sizes(&pool, doc_id).await.is_empty());
        for method in ["GET", "DELETE"] {
            let (status, _) = call(&app, &admin, method, &path, None).await;
            assert_eq!(status, StatusCode::NOT_FOUND, "{method}");
        }
    }

    // Validation, an unknown personality, and URL ingestion (not ported).
    for bad in [r#"{"title":"t"}"#, r#"{"text":"x","title":"  "}"#] {
        let (status, _) = call(
            &app,
            &admin,
            "POST",
            "/api/v1/brain/documents/ingest-text",
            Some(bad),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
    }
    let (status, _) = call(
        &app,
        &admin,
        "POST",
        "/api/v1/brain/documents/ingest-text",
        Some(r#"{"text":"x","title":"t","personalityId":"no-such-personality"}"#),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = call(
        &app,
        &admin,
        "POST",
        "/api/v1/brain/documents/ingest-url",
        Some(r#"{"url":"file:///etc/passwd"}"#),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = call(
        &app,
        &admin,
        "POST",
        "/api/v1/brain/documents/ingest-url",
        Some(r#"{"url":"https://example.com"}"#),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_IMPLEMENTED);
}

/// A unit vector along `axis`, with a little weight on the next axis.
fn embedding(axis: usize) -> Vec<f32> {
    let mut v = vec![0.0_f32; EMBEDDING_DIMENSIONS];
    v[axis] = 1.0;
    v[(axis + 1) % EMBEDDING_DIMENSIONS] = 0.1;
    v
}

#[tokio::test]
async fn pg_vector_indexes_memories_and_knowledge_in_place() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let tenant = format!("vec-{}", uuid::Uuid::now_v7());
    let store = PgVectorStore::new(pool.clone(), tenant.clone());

    let (memory, knowledge) = (
        uuid::Uuid::now_v7().to_string(),
        uuid::Uuid::now_v7().to_string(),
    );
    sqlx::query(
        "INSERT INTO brain.memories (id, type, content, source, created_at, updated_at, tenant_id)
         VALUES ($1, 'semantic', 'm', 'test', 1, 1, $2)",
    )
    .bind(&memory)
    .bind(&tenant)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO brain.knowledge (id, topic, content, source, created_at, updated_at, tenant_id)
         VALUES ($1, 't', 'k', 'test', 1, 1, $2)",
    )
    .bind(&knowledge)
    .bind(&tenant)
    .execute(&pool)
    .await
    .unwrap();

    store
        .insert(&memory, &embedding(3), Value::Null)
        .await
        .unwrap();
    store
        .insert_batch(&[(knowledge.clone(), embedding(200), Value::Null)])
        .await
        .unwrap();
    assert_eq!(store.count().await.unwrap(), 2);

    // Unknown ids, wrong widths and zero vectors are not indexed.
    assert!(
        store
            .insert("no-such-entry", &embedding(1), Value::Null)
            .await
            .is_err()
    );
    assert!(matches!(
        store.insert(&memory, &[1.0, 0.0], Value::Null).await,
        Err(VectorError::DimensionMismatch {
            expected: 384,
            got: 2
        })
    ));
    store
        .insert(&memory, &[0.0; EMBEDDING_DIMENSIONS], Value::Null)
        .await
        .unwrap();
    assert_eq!(store.count().await.unwrap(), 2);

    // Only the kind asked for; a zero query finds nothing.
    let search = async |axis: usize, kind| {
        store
            .search(&embedding(axis), kind, 5, 0.5)
            .await
            .unwrap()
            .into_iter()
            .map(|hit| (hit.id, hit.score, hit.metadata["kind"].clone()))
            .collect::<Vec<_>>()
    };
    let hits = search(3, EntryKind::Memory).await;
    assert_eq!(hits.len(), 1, "{hits:?}");
    assert_eq!((&hits[0].0, &hits[0].2), (&memory, &"memory".into()));
    assert!((hits[0].1 - 1.0).abs() < 1e-4);
    assert!(search(3, EntryKind::Knowledge).await.is_empty());
    let hits = search(200, EntryKind::Knowledge).await;
    assert_eq!((&hits[0].0, &hits[0].2), (&knowledge, &"knowledge".into()));
    assert!(search(200, EntryKind::Memory).await.is_empty());
    assert!(
        store
            .search(&[0.0; EMBEDDING_DIMENSIONS], EntryKind::Memory, 5, 0.0)
            .await
            .unwrap()
            .is_empty()
    );

    // A zero embedding written by an older build scores NaN: never a hit.
    sqlx::query("UPDATE brain.knowledge SET embedding = $1::vector WHERE id = $2")
        .bind(vec![0.0_f32; EMBEDDING_DIMENSIONS])
        .bind(&knowledge)
        .execute(&pool)
        .await
        .unwrap();
    let hits = store
        .search(&embedding(3), EntryKind::Knowledge, 5, 0.0)
        .await
        .unwrap();
    assert!(hits.is_empty(), "{hits:?}");

    // Delete clears the vector, not the entry.
    assert!(store.delete(&memory).await.unwrap());
    assert!(!store.delete(&memory).await.unwrap());
    let still_there: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM brain.memories WHERE id = $1")
        .bind(&memory)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(still_there, 1);

    sqlx::query("DELETE FROM brain.memories WHERE tenant_id = $1")
        .bind(&tenant)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("DELETE FROM brain.knowledge WHERE tenant_id = $1")
        .bind(&tenant)
        .execute(&pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn knowledge_is_taught_read_and_edited() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    let teach = "/api/v1/brain/knowledge";

    // What the dashboard sends …
    let body = r#"{"topic":"Tides","content":"  High at noon  "}"#;
    let (status, taught) = call(&app, &admin, "POST", teach, Some(body)).await;
    assert_eq!(status, StatusCode::CREATED, "{taught}");
    assert_eq!(taught["entry"], taught["knowledge"]);
    let entry = &taught["entry"];
    assert_eq!(entry["topic"], "Tides");
    assert_eq!(entry["content"], "High at noon");
    assert_eq!(entry["source"], "user");
    let one = format!("{teach}/{}", entry["id"].as_str().unwrap());

    // … and what the MCP tool does.
    let body = r#"{"type":"procedure","content":"Reef early","source":"mcp"}"#;
    let (status, stored) = call(&app, &admin, "POST", teach, Some(body)).await;
    assert_eq!(status, StatusCode::CREATED, "{stored}");
    assert_eq!(stored["knowledge"]["topic"], "procedure");
    assert_eq!(stored["knowledge"]["source"], "mcp");
    for bad in [r#"{"content":"x"}"#, r#"{"topic":"x","content":" "}"#] {
        let (status, _) = call(&app, &admin, "POST", teach, Some(bad)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
    }

    let (status, read) = call(&app, &admin, "GET", &one, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(read["knowledge"], *entry);

    // New content drops the embedding of the old; a new confidence does not.
    let id = entry["id"].as_str().unwrap();
    let embedded = async || -> bool {
        sqlx::query_scalar("SELECT embedding IS NOT NULL FROM brain.knowledge WHERE id = $1")
            .bind(id)
            .fetch_one(&pool)
            .await
            .unwrap()
    };
    let mut vector = vec![0.0f32; EMBEDDING_DIMENSIONS];
    vector[0] = 1.0;
    PgVectorStore::new(pool.clone(), "default".into())
        .insert(id, &vector, Value::Null)
        .await
        .unwrap();
    let (status, edited) = call(&app, &admin, "PUT", &one, Some(r#"{"confidence":0.4}"#)).await;
    assert_eq!(status, StatusCode::OK, "{edited}");
    assert_eq!(edited["knowledge"]["confidence"], 0.4);
    assert_eq!(edited["knowledge"]["content"], "High at noon");
    assert!(embedded().await);
    let (_, edited) = call(
        &app,
        &admin,
        "PUT",
        &one,
        Some(r#"{"content":"Low at noon"}"#),
    )
    .await;
    assert_eq!(edited["knowledge"]["content"], "Low at noon");
    assert_eq!(edited["knowledge"]["confidence"], 0.4);
    assert!(!embedded().await);

    for (path, body, expected) in [
        (one.as_str(), r#"{"content":" "}"#, StatusCode::BAD_REQUEST),
        (one.as_str(), r#"{"confidence":2}"#, StatusCode::BAD_REQUEST),
        (
            "/api/v1/brain/knowledge/none",
            r#"{"confidence":0.5}"#,
            StatusCode::NOT_FOUND,
        ),
    ] {
        let (status, _) = call(&app, &admin, "PUT", path, Some(body)).await;
        assert_eq!(status, expected, "{body}");
    }
    let (status, _) = call(&app, &admin, "GET", "/api/v1/brain/knowledge/none", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn memories_and_knowledge_are_found_by_the_words_of_a_question() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let app = build_router(state);
    let admin = common::test_token("admin");
    // Words of this test alone: nothing else in the database has them.
    let tag = uuid::Uuid::now_v7().simple().to_string();
    let (dog, owner, other) = (format!("dog{tag}"), format!("a{tag}"), format!("b{tag}"));
    for (kind, content, personality) in [
        ("semantic", format!("Her {dog} answers to Rex"), None),
        (
            "episodic",
            format!("Walked the {dog} in rain{tag}"),
            Some(&owner),
        ),
        ("semantic", format!("Other people's {dog}"), Some(&other)),
        ("semantic", format!("100%{tag} wool"), None),
    ] {
        let body = serde_json::json!({
            "type": kind, "content": content, "source": "test", "personalityId": personality,
        })
        .to_string();
        let (status, _) = call(&app, &admin, "POST", "/api/v1/brain/memories", Some(&body)).await;
        assert_eq!(status, StatusCode::CREATED);
        let body = serde_json::json!({
            "topic": "pets", "content": content, "personalityId": personality,
        })
        .to_string();
        let (status, _) = call(&app, &admin, "POST", "/api/v1/brain/knowledge", Some(&body)).await;
        assert_eq!(status, StatusCode::CREATED);
    }
    let contents = |rows: &Value| -> Vec<String> {
        let mut found: Vec<String> = rows
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["content"].as_str().unwrap().to_string())
            .collect();
        found.sort();
        found
    };
    let get = async |path: String| {
        let (status, body) = call(&app, &admin, "GET", &path, None).await;
        assert_eq!(status, StatusCode::OK, "{path}: {body}");
        body
    };
    let rex = format!("Her {dog} answers to Rex");
    let walk = format!("Walked the {dog} in rain{tag}");
    let foreign = format!("Other people's {dog}");
    let question = format!("What%20is%20the%20name%20of%20my%20{dog}%3F");

    // The MCP tool asks with `q` and `types`, the dashboard with `search`.
    let found = get(format!("/api/v1/brain/memories?q={question}")).await;
    assert_eq!(
        contents(&found["memories"]),
        [rex.as_str(), foreign.as_str(), walk.as_str()]
    );
    let found = get(format!(
        "/api/v1/brain/memories?search={question}&personalityId={owner}"
    ))
    .await;
    assert_eq!(contents(&found["memories"]), [rex.as_str(), walk.as_str()]);
    let found = get(format!(
        "/api/v1/brain/memories?q={question}&types=episodic,procedural"
    ))
    .await;
    assert_eq!(contents(&found["memories"]), [walk.as_str()]);
    let listed = get(format!(
        "/api/v1/brain/memories?types=episodic&personalityId={owner}&limit=1"
    ))
    .await;
    assert_eq!(listed["memories"][0]["type"], "episodic");

    let found = get(format!(
        "/api/v1/brain/search?q={question}&types=semantic&personalityId={owner}"
    ))
    .await;
    assert_eq!(contents(&found), [rex.as_str()]);

    // The entry with the most of the words comes first.
    let found = get(format!("/api/v1/brain/knowledge?q=rain{tag}%20or%20{dog}")).await;
    assert_eq!(found["knowledge"][0]["content"], walk.as_str());
    assert_eq!(found["knowledge"].as_array().unwrap().len(), 3);
    let found = get(format!(
        "/api/v1/brain/knowledge?q={question}&personalityId={owner}"
    ))
    .await;
    assert_eq!(contents(&found["knowledge"]), [rex, walk]);

    // Without a word to look for, `%` and `_` stand for themselves.
    let found = get("/api/v1/brain/knowledge?q=_%25_&limit=100".to_string()).await;
    assert_eq!(contents(&found["knowledge"]), Vec::<String>::new());
}

/// Finds every text alike, so that only the filters tell memories apart.
struct SameForAll;

impl EmbeddingProvider for SameForAll {
    async fn embed(&self, texts: &[String]) -> EmbedResult {
        let mut vector = vec![0.0; EMBEDDING_DIMENSIONS];
        vector[0] = 1.0;
        Ok(vec![vector; texts.len()])
    }

    fn dimensions(&self) -> usize {
        EMBEDDING_DIMENSIONS
    }

    fn name(&self) -> &str {
        "same-for-all"
    }
}

#[tokio::test]
async fn semantic_recall_keeps_to_the_personality_and_the_types() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    // A tenant of its own keeps the other tests' embeddings out.
    let tenant = uuid::Uuid::now_v7().to_string();
    let brain = BrainManager::new(
        pool.clone(),
        tenant.clone(),
        BrainConfig::default(),
        SameForAll,
        PgVectorStore::new(pool, tenant),
    );
    for (kind, content, personality) in [
        ("semantic", "shared", None),
        ("episodic", "own", Some("a")),
        ("semantic", "foreign", Some("b")),
    ] {
        brain
            .remember(kind, content, "test", &Value::Null, 0.5, personality)
            .await
            .unwrap();
    }
    let recall = async |limit, personality, types: Option<&[&str]>| {
        let found = brain
            .recall("no word in common", limit, personality, types)
            .await
            .unwrap();
        let mut found: Vec<String> = found.into_iter().map(|m| m.memory.content).collect();
        found.sort();
        found
    };
    assert_eq!(recall(10, None, None).await, ["foreign", "own", "shared"]);
    assert_eq!(recall(10, Some("a"), None).await, ["own", "shared"]);
    // Filtered hits do not use up the limit.
    assert_eq!(recall(2, Some("a"), None).await, ["own", "shared"]);
    assert_eq!(recall(10, Some("a"), Some(&["episodic"])).await, ["own"]);
}

#[tokio::test]
async fn a_long_document_does_not_push_the_memories_out() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let tenant = uuid::Uuid::now_v7().to_string();
    let brain = BrainManager::new(
        pool.clone(),
        tenant.clone(),
        BrainConfig::default(),
        SameForAll,
        PgVectorStore::new(pool, tenant),
    );
    // More chunks than a search asks for, all as near as the memory is.
    for chunk in 0..40 {
        brain
            .learn(&format!("handbook {chunk}"), "chapter", "doc", 0.9, None)
            .await
            .unwrap();
    }
    brain
        .learn("private", "for b only", "doc", 0.9, Some("b"))
        .await
        .unwrap();
    brain
        .remember("semantic", "likes tea", "test", &Value::Null, 0.5, None)
        .await
        .unwrap();

    let found = brain
        .recall("no word in common", 5, None, None)
        .await
        .unwrap();
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].memory.content, "likes tea");

    // Neither has a word of the question: both were found by their meaning.
    let context = brain
        .get_relevant_context("no word in common", Some("a"))
        .await
        .unwrap();
    assert!(context.contains("likes tea"), "{context}");
    assert_eq!(context.matches("**: chapter").count(), 5, "{context}");
    assert!(!context.contains("for b only"), "{context}");
    // What is found by its words and by its meaning goes first, and once.
    let context = brain
        .get_relevant_context("handbook 7 chapter", None)
        .await
        .unwrap();
    assert_eq!(context.matches("**: chapter").count(), 5, "{context}");
}

/// Embeds a text while somebody else edits it.
struct EditedMeanwhile(sqlx::PgPool);

impl EmbeddingProvider for EditedMeanwhile {
    async fn embed(&self, texts: &[String]) -> EmbedResult {
        for table in [
            "UPDATE brain.memories SET content = 'new' WHERE content = ANY($1)",
            "UPDATE brain.knowledge SET content = 'new' WHERE content = ANY($1)",
        ] {
            sqlx::query(table)
                .bind(texts)
                .execute(&self.0)
                .await
                .unwrap();
        }
        SameForAll.embed(texts).await
    }

    fn dimensions(&self) -> usize {
        EMBEDDING_DIMENSIONS
    }

    fn name(&self) -> &str {
        "edited-meanwhile"
    }
}

#[tokio::test]
async fn an_entry_never_gets_the_vector_of_a_text_it_no_longer_has() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let tenant = uuid::Uuid::now_v7().to_string();
    let store = PgVectorStore::new(pool.clone(), tenant.clone());
    let brain = BrainManager::new(
        pool.clone(),
        tenant.clone(),
        BrainConfig::default(),
        EditedMeanwhile(pool.clone()),
        PgVectorStore::new(pool, tenant),
    );
    let (one, two) = (
        uuid::Uuid::now_v7().to_string(),
        uuid::Uuid::now_v7().to_string(),
    );
    let memory = brain
        .remember("semantic", &one, "test", &Value::Null, 0.5, None)
        .await
        .unwrap();
    brain.learn("t", &two, "test", 0.9, None).await.unwrap();
    assert_eq!(store.count().await.unwrap(), 0);
    // Embedded as it is, the text is indexed.
    brain
        .revise_memory(&memory.id, Some("new"), None, None)
        .await
        .unwrap();
    assert_eq!(store.count().await.unwrap(), 1);
}

/// Texts are as close as they have words in common, "canine" being a "dog".
struct SharedWords;

impl EmbeddingProvider for SharedWords {
    async fn embed(&self, texts: &[String]) -> EmbedResult {
        let vector = |text: &String| {
            let mut sum = vec![0.0f32; EMBEDDING_DIMENSIONS];
            for word in text.to_lowercase().replace("canine", "dog").split(' ') {
                // A pseudorandom direction for each word.
                let hash = sy_core::crypto::sha256(word.as_bytes());
                for (i, x) in sum.iter_mut().enumerate() {
                    let byte = hash.as_bytes()[i % hash.len()] as usize;
                    *x += if (byte * (i + 7) * 2_654_435_761) >> 13 & 1 == 0 {
                        1.0
                    } else {
                        -1.0
                    };
                }
            }
            sum
        };
        Ok(texts.iter().map(vector).collect())
    }

    fn dimensions(&self) -> usize {
        EMBEDDING_DIMENSIONS
    }

    fn name(&self) -> &str {
        "shared-words"
    }
}

#[tokio::test]
async fn an_edited_memory_is_found_by_its_new_meaning() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state.with_embeddings(SharedWords));
    let admin = common::test_token("admin");
    let tag = uuid::Uuid::now_v7().simple().to_string();
    let (paris, nuts) = (format!("paris{tag}"), format!("nuts{tag}"));

    let body = serde_json::json!({ "type": "semantic", "content": paris, "source": "test" });
    let (status, created) = call(
        &app,
        &admin,
        "POST",
        "/api/v1/brain/memories",
        Some(&body.to_string()),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    assert_eq!(created["memory"]["content"], paris.as_str());
    assert_eq!(created["memory"]["context"], serde_json::json!({}));
    let one = format!(
        "/api/v1/brain/memories/{}",
        created["memory"]["id"].as_str().unwrap()
    );
    let similar = async |query: &str, more: &str| {
        let path = format!("/api/v1/brain/search/similar?query={query}&threshold=0.9{more}");
        let (status, found) = call(&app, &admin, "GET", &path, None).await;
        assert_eq!(status, StatusCode::OK, "{found}");
        found["results"].as_array().unwrap().clone()
    };
    let found = similar(&paris, "").await;
    assert_eq!(found.len(), 1, "{found:?}");
    assert_eq!(found[0]["id"], created["memory"]["id"]);
    assert_eq!(found[0]["content"], paris.as_str());
    assert_eq!(found[0]["metadata"]["type"], "memory");
    assert_eq!(
        found[0]["metadata"]["memoryType"],
        created["memory"]["type"]
    );
    assert!(similar(&paris, "&type=knowledge").await.is_empty());
    assert_eq!(similar(&paris, "&type=memories").await.len(), 1);

    // A change of the importance alone leaves the rest, the vector included.
    let (status, edited) = call(&app, &admin, "PUT", &one, Some(r#"{"importance":0.9}"#)).await;
    assert_eq!(status, StatusCode::OK, "{edited}");
    assert_eq!(edited["memory"]["importance"], 0.9);
    assert_eq!(edited["memory"]["content"], paris.as_str());
    assert_eq!(similar(&paris, "").await.len(), 1);

    let body = serde_json::json!({ "content": nuts }).to_string();
    let (status, _) = call(&app, &admin, "PUT", &one, Some(&body)).await;
    assert_eq!(status, StatusCode::OK);
    assert!(similar(&paris, "").await.is_empty());
    assert_eq!(similar(&nuts, "").await.len(), 1);
    let (_, read) = call(&app, &admin, "GET", &one, None).await;
    assert_eq!(read["memory"]["content"], nuts.as_str());
    assert_eq!(read["memory"]["importance"], 0.9);

    // Without a provider the old vector goes all the same: found by its words
    // only is better than found by a meaning it no longer has.
    let app = build_router(common::db_state().await.unwrap());
    let embedded = async || -> bool {
        sqlx::query_scalar("SELECT embedding IS NOT NULL FROM brain.memories WHERE content = $1")
            .bind(&nuts)
            .fetch_optional(&pool)
            .await
            .unwrap()
            .unwrap_or(false)
    };
    let (_, _) = call(&app, &admin, "PUT", &one, Some(&body)).await;
    assert!(embedded().await, "the same content keeps its vector");
    let (status, _) = call(&app, &admin, "PUT", &one, Some(r#"{"content":"x"}"#)).await;
    assert_eq!(status, StatusCode::OK);
    let (_, _) = call(&app, &admin, "PUT", &one, Some(&body)).await;
    assert!(!embedded().await);

    for (path, body, expected) in [
        (one.as_str(), r#"{"content":" "}"#, StatusCode::BAD_REQUEST),
        (
            "/api/v1/brain/memories/none",
            r#"{"importance":0.5}"#,
            StatusCode::NOT_FOUND,
        ),
    ] {
        let (status, _) = call(&app, &admin, "PUT", path, Some(body)).await;
        assert_eq!(status, expected, "{body}");
    }
}

#[tokio::test]
async fn reindexing_embeds_what_was_stored_without_a_provider() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let admin = common::test_token("admin");
    let tag = uuid::Uuid::now_v7().simple().to_string();
    let content = format!("a dog{tag}");

    // Stored while there is no provider, which reindexing says.
    let app = build_router(state);
    for (path, body) in [
        (
            "/api/v1/brain/memories",
            serde_json::json!({ "type": "semantic", "content": content, "source": "test" }),
        ),
        (
            "/api/v1/brain/knowledge",
            serde_json::json!({ "topic": "pets", "content": content }),
        ),
    ] {
        let (status, _) = call(&app, &admin, "POST", path, Some(&body.to_string())).await;
        assert_eq!(status, StatusCode::CREATED);
    }
    let reindex = "/api/v1/brain/reindex";
    let (status, answer) = call(&app, &admin, "POST", reindex, None).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    let message = answer["error"].as_str().unwrap();
    assert!(message.contains("no embedding provider"), "{message}");

    let app = build_router(
        common::db_state()
            .await
            .unwrap()
            .with_embeddings(SharedWords),
    );
    let (status, answer) = call(&app, &admin, "POST", reindex, None).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert!(answer["memoriesCount"].as_i64().unwrap() >= 1, "{answer}");
    assert!(answer["knowledgeCount"].as_i64().unwrap() >= 1, "{answer}");
    let path = format!("/api/v1/brain/search/similar?query=a%20canine{tag}&threshold=0.9");
    let mut found = 0;
    for _ in 0..200 {
        let (status, answer) = call(&app, &admin, "GET", &path, None).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        found = answer["results"].as_array().unwrap().len();
        if found == 2 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert_eq!(found, 2, "the memory and the knowledge entry");

    sqlx::query("DELETE FROM brain.memories WHERE content = $1")
        .bind(&content)
        .execute(&pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn long_text_is_measured_in_characters() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let app = build_router(state);
    let admin = common::test_token("admin");
    // 1,500 characters are 4,500 bytes.
    let reply = serde_json::json!({ "content": "日本語".repeat(500) }).to_string();
    let (status, stored) = call(&app, &admin, "POST", "/api/v1/chat/remember", Some(&reply)).await;
    assert_eq!(status, StatusCode::OK, "{stored}");

    let long = "é".repeat(4_097);
    for (path, body) in [
        (
            "/api/v1/brain/memories",
            serde_json::json!({ "type": "semantic", "content": long, "source": "test" }),
        ),
        (
            "/api/v1/brain/knowledge",
            serde_json::json!({ "topic": "accents", "content": long }),
        ),
    ] {
        let (status, answer) = call(&app, &admin, "POST", path, Some(&body.to_string())).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{path}: {answer}");
        assert!(answer["error"].as_str().unwrap().contains("4097"));
    }
    for bad in [
        r#"{"type":"rumour","content":"x","source":"test"}"#,
        r#"{"type":"semantic","content":" ","source":"test"}"#,
    ] {
        let (status, _) = call(&app, &admin, "POST", "/api/v1/brain/memories", Some(bad)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
    }
}

#[tokio::test]
async fn what_the_brain_cannot_do_is_not_reported_as_done() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let app = build_router(state);
    let admin = common::test_token("admin");
    for (method, path, body) in [
        ("POST", "/api/v1/brain/consolidation/run", None),
        ("POST", "/api/v1/brain/sync", None),
        ("GET", "/api/v1/brain/sync/status", None),
        (
            "PUT",
            "/api/v1/brain/sync/config",
            Some(r#"{"enabled":true,"path":"/vault"}"#),
        ),
    ] {
        let (status, answer) = call(&app, &admin, method, path, body).await;
        assert_eq!(status, StatusCode::NOT_IMPLEMENTED, "{method} {path}");
        assert!(answer["message"].is_string(), "{answer}");
    }
    let (status, config) = call(&app, &admin, "GET", "/api/v1/brain/sync/config", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        config,
        serde_json::json!({ "configured": false, "enabled": false })
    );
    let (_, heartbeat) = call(&app, &admin, "GET", "/api/v1/brain/heartbeat/status", None).await;
    assert_eq!(heartbeat["running"], false);

    // Neither is a search by meaning without a provider, or without a query.
    for (query, expected) in [
        ("query=x", StatusCode::SERVICE_UNAVAILABLE),
        ("query=%20", StatusCode::BAD_REQUEST),
        ("query=x&type=skills", StatusCode::BAD_REQUEST),
    ] {
        let path = format!("/api/v1/brain/search/similar?{query}");
        let (status, _) = call(&app, &admin, "GET", &path, None).await;
        assert_eq!(status, expected, "{query}");
    }
}

#[tokio::test]
async fn statistics_are_of_the_personality_and_the_global_entries() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let app = build_router(state);
    let admin = common::test_token("admin");
    let owner = format!("p{}", uuid::Uuid::now_v7().simple());
    let stats = async |path: &str, personality: &str| {
        let path = format!("/api/v1/brain/{path}?personalityId={personality}");
        let (status, body) = call(&app, &admin, "GET", &path, None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        body["stats"].clone()
    };
    let content = format!("only {owner} knows");
    let body = serde_json::json!({
        "type": "procedural", "content": content, "source": "test", "personalityId": owner,
    })
    .to_string();
    let (_, created) = call(&app, &admin, "POST", "/api/v1/brain/memories", Some(&body)).await;

    // Other tests add global entries meanwhile; `nobody` has just those.
    let before = stats("stats", "nobody").await;
    let mine = stats("stats", &owner).await;
    let after = stats("stats", "nobody").await;
    let total = |v: &Value| v["memories"]["total"].as_i64().unwrap();
    assert!(total(&mine) > total(&before) && total(&mine) <= total(&after) + 1);
    assert!(mine["memories"]["byType"]["procedural"].as_i64().unwrap() >= 1);
    assert!(mine["knowledge"]["total"].is_i64() && mine["skills"]["total"].is_i64());

    // Recalled often and just now, it is the most active one.
    for _ in 0..30 {
        let path = format!("/api/v1/brain/search?q={owner}&personalityId={owner}");
        let (_, found) = call(&app, &admin, "GET", &path, None).await;
        assert_eq!(found[0]["content"], content.as_str());
    }
    let used = stats("cognitive-stats", &owner).await;
    assert_eq!(used["topMemories"][0]["id"], created["memory"]["id"]);
    assert!(used["topMemories"][0]["activation"].as_f64().unwrap() > 3.0);
    let today = chrono::Utc::now().format("%Y-%m-%d").to_string();
    let trend = used["accessTrend"].as_array().unwrap();
    assert!(
        trend
            .iter()
            .any(|day| day["day"] == today.as_str() && day["count"].is_i64())
    );
    let others = stats("cognitive-stats", "nobody").await;
    assert_ne!(others["topMemories"][0]["id"], created["memory"]["id"]);
}
