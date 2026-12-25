//! Brain storage — memories and knowledge CRUD via PostgreSQL.

use serde::{Deserialize, Serialize};
use sqlx::PgPool;

use crate::brain::vector::EntryKind;

/// Memory row from brain.memories table.
#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct MemoryRow {
    pub id: String,
    pub r#type: String,
    pub content: String,
    pub source: String,
    pub context: serde_json::Value,
    pub importance: f64,
    pub access_count: i32,
    pub last_accessed_at: Option<i64>,
    pub expires_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
    pub personality_id: Option<String>,
    pub tenant_id: String,
}

/// Knowledge row from brain.knowledge table.
#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeRow {
    pub id: String,
    pub topic: String,
    pub content: String,
    pub source: String,
    pub confidence: f64,
    pub supersedes: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub personality_id: Option<String>,
    pub tenant_id: String,
}

/// A knowledge-base document from `brain.documents`: the ingestion record.
/// Its text lives in `brain.knowledge` as chunks whose source is
/// `document:{id}:chunk{n}`.
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct DocumentRow {
    pub id: String,
    pub personality_id: Option<String>,
    pub title: String,
    pub filename: Option<String>,
    pub format: Option<String>,
    pub source_url: Option<String>,
    pub visibility: String,
    pub status: String,
    pub chunk_count: i32,
    pub error_message: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub source_quality: Option<serde_json::Value>,
    pub trust_score: Option<f32>,
}

/// Trust score of a document that has not been rated (TS `DEFAULT_TRUST_SCORE`).
const DEFAULT_TRUST_SCORE: f32 = 0.5;

impl DocumentRow {
    /// The TS `KbDocument` shape.
    pub fn to_json(&self) -> serde_json::Value {
        serde_json::json!({
            "id": self.id,
            "personalityId": self.personality_id,
            "title": self.title,
            "filename": self.filename,
            "format": self.format,
            "sourceUrl": self.source_url,
            "visibility": self.visibility,
            "status": self.status,
            "chunkCount": self.chunk_count,
            "errorMessage": self.error_message,
            "sourceQuality": self.source_quality,
            "trustScore": self.trust_score.unwrap_or(DEFAULT_TRUST_SCORE),
            "createdAt": self.created_at,
            "updatedAt": self.updated_at,
        })
    }
}

/// Insert a new memory.
#[allow(clippy::too_many_arguments)]
pub async fn insert_memory(
    pool: &PgPool,
    id: &str,
    memory_type: &str,
    content: &str,
    source: &str,
    context: &serde_json::Value,
    importance: f64,
    personality_id: Option<&str>,
    tenant_id: &str,
) -> Result<MemoryRow, sqlx::Error> {
    let now = now_ms();
    sqlx::query_as::<_, MemoryRow>(
        "INSERT INTO brain.memories (id, type, content, source, context, importance, access_count, created_at, updated_at, personality_id, tenant_id)
         VALUES ($1, $2, $3, $4, $5, $6, 0, $7, $7, $8, $9)
         RETURNING *",
    )
    .bind(id)
    .bind(memory_type)
    .bind(content)
    .bind(source)
    .bind(context)
    .bind(importance)
    .bind(now)
    .bind(personality_id)
    .bind(tenant_id)
    .fetch_one(pool)
    .await
}

/// Get a memory by ID.
pub async fn get_memory(
    pool: &PgPool,
    id: &str,
    tenant_id: &str,
) -> Result<Option<MemoryRow>, sqlx::Error> {
    sqlx::query_as::<_, MemoryRow>("SELECT * FROM brain.memories WHERE id = $1 AND tenant_id = $2")
        .bind(id)
        .bind(tenant_id)
        .fetch_optional(pool)
        .await
}

/// Newest-first memories. `types` narrows to those types, `personality_id` to
/// that personality's memories and the global ones.
pub async fn list_memories(
    pool: &PgPool,
    tenant_id: &str,
    types: Option<&[&str]>,
    personality_id: Option<&str>,
    limit: i64,
    offset: i64,
) -> Result<Vec<MemoryRow>, sqlx::Error> {
    sqlx::query_as::<_, MemoryRow>(
        "SELECT * FROM brain.memories
         WHERE tenant_id = $1
           AND ($2::text[] IS NULL OR type = ANY($2))
           AND ($3::text IS NULL OR personality_id = $3 OR personality_id IS NULL)
         ORDER BY created_at DESC LIMIT $4 OFFSET $5",
    )
    .bind(tenant_id)
    .bind(types)
    .bind(personality_id)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await
}

/// Change a memory; `None` leaves a field as it is. New content drops the
/// embedding of the old one.
pub async fn update_memory(
    pool: &PgPool,
    id: &str,
    content: Option<&str>,
    importance: Option<f64>,
    context: Option<&serde_json::Value>,
    tenant_id: &str,
) -> Result<Option<MemoryRow>, sqlx::Error> {
    sqlx::query_as::<_, MemoryRow>(
        "UPDATE brain.memories
         SET content = COALESCE($1, content),
             importance = COALESCE($2, importance),
             context = COALESCE($3, context),
             embedding = CASE WHEN COALESCE($1, content) = content THEN embedding END,
             updated_at = $4
         WHERE id = $5 AND tenant_id = $6
         RETURNING *",
    )
    .bind(content)
    .bind(importance)
    .bind(context)
    .bind(now_ms())
    .bind(id)
    .bind(tenant_id)
    .fetch_optional(pool)
    .await
}

/// Words that say nothing about what a message is about.
#[rustfmt::skip]
const STOP_WORDS: &[&str] = &[
    "about", "all", "also", "and", "any", "are", "been", "but", "can", "could", "did", "does",
    "for", "from", "get", "had", "has", "have", "her", "here", "him", "his", "how", "into", "its",
    "just", "let", "like", "may", "might", "more", "not", "now", "our", "out", "please", "she",
    "should", "some", "such", "tell", "than", "that", "the", "their", "them", "then", "there",
    "these", "they", "this", "those", "was", "were", "what", "when", "where", "which", "who",
    "why", "will", "with", "would", "you", "your",
];

/// Most words of a query that are looked for.
const MAX_KEYWORDS: usize = 20;

/// `ILIKE` patterns for the words of a query; for the query as a whole when
/// none of its words is worth looking for (an empty one matches everything).
fn like_patterns(query: &str) -> Vec<String> {
    let mut words: Vec<String> = Vec::new();
    for word in query.split(|c: char| !c.is_alphanumeric()) {
        let word = word.to_lowercase();
        // Short words are noise in languages written with the Latin alphabet
        // and ordinary words in, say, Chinese.
        let shortest = if word.is_ascii() { 3 } else { 2 };
        if word.chars().count() >= shortest
            && !STOP_WORDS.contains(&word.as_str())
            && !words.contains(&word)
        {
            words.push(word);
            if words.len() == MAX_KEYWORDS {
                break;
            }
        }
    }
    if words.is_empty() {
        words.push(query.trim().to_string());
    }
    words
        .iter()
        .map(|word| {
            let escaped = word
                .replace('\\', "\\\\")
                .replace('%', "\\%")
                .replace('_', "\\_");
            format!("%{escaped}%")
        })
        .collect()
}

/// Memories with any word of the query, those with the most of them first.
/// `types` and `personality_id` narrow as in [`list_memories`].
pub async fn search_memories(
    pool: &PgPool,
    tenant_id: &str,
    query: &str,
    types: Option<&[&str]>,
    personality_id: Option<&str>,
    limit: i64,
) -> Result<Vec<MemoryRow>, sqlx::Error> {
    sqlx::query_as::<_, MemoryRow>(
        "SELECT * FROM brain.memories m
         WHERE tenant_id = $1
           AND content ILIKE ANY($2::text[])
           AND ($3::text[] IS NULL OR type = ANY($3))
           AND ($4::text IS NULL OR personality_id = $4 OR personality_id IS NULL)
         ORDER BY (SELECT COUNT(*) FROM unnest($2::text[]) AS word WHERE m.content ILIKE word) DESC,
                  importance DESC, updated_at DESC
         LIMIT $5",
    )
    .bind(tenant_id)
    .bind(like_patterns(query))
    .bind(types)
    .bind(personality_id)
    .bind(limit)
    .fetch_all(pool)
    .await
}

/// Delete a memory by ID.
pub async fn delete_memory(pool: &PgPool, id: &str, tenant_id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM brain.memories WHERE id = $1 AND tenant_id = $2")
        .bind(id)
        .bind(tenant_id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}

/// Insert a knowledge entry.
#[allow(clippy::too_many_arguments)]
pub async fn insert_knowledge(
    pool: &PgPool,
    id: &str,
    topic: &str,
    content: &str,
    source: &str,
    confidence: f64,
    personality_id: Option<&str>,
    tenant_id: &str,
) -> Result<KnowledgeRow, sqlx::Error> {
    let now = now_ms();
    sqlx::query_as::<_, KnowledgeRow>(
        "INSERT INTO brain.knowledge (id, topic, content, source, confidence, created_at, updated_at, personality_id, tenant_id)
         VALUES ($1, $2, $3, $4, $5, $6, $6, $7, $8)
         RETURNING *",
    )
    .bind(id)
    .bind(topic)
    .bind(content)
    .bind(source)
    .bind(confidence)
    .bind(now)
    .bind(personality_id)
    .bind(tenant_id)
    .fetch_one(pool)
    .await
}

/// Knowledge with any word of the query in its topic or content, the entries
/// with the most of them first.
pub async fn query_knowledge(
    pool: &PgPool,
    tenant_id: &str,
    query: &str,
    personality_id: Option<&str>,
    limit: i64,
) -> Result<Vec<KnowledgeRow>, sqlx::Error> {
    sqlx::query_as::<_, KnowledgeRow>(
        "SELECT * FROM brain.knowledge k
         WHERE tenant_id = $1
           AND (topic ILIKE ANY($2::text[]) OR content ILIKE ANY($2::text[]))
           AND ($3::text IS NULL OR personality_id = $3 OR personality_id IS NULL)
         ORDER BY (SELECT COUNT(*) FROM unnest($2::text[]) AS word
                   WHERE k.topic ILIKE word OR k.content ILIKE word) DESC,
                  confidence DESC, updated_at DESC
         LIMIT $4",
    )
    .bind(tenant_id)
    .bind(like_patterns(query))
    .bind(personality_id)
    .bind(limit)
    .fetch_all(pool)
    .await
}

/// Get a knowledge entry by ID.
pub async fn get_knowledge(
    pool: &PgPool,
    id: &str,
    tenant_id: &str,
) -> Result<Option<KnowledgeRow>, sqlx::Error> {
    sqlx::query_as::<_, KnowledgeRow>(
        "SELECT * FROM brain.knowledge WHERE id = $1 AND tenant_id = $2",
    )
    .bind(id)
    .bind(tenant_id)
    .fetch_optional(pool)
    .await
}

/// Change a knowledge entry; `None` leaves a field as it is. New content
/// drops the embedding of the old one.
pub async fn update_knowledge(
    pool: &PgPool,
    id: &str,
    content: Option<&str>,
    confidence: Option<f64>,
    tenant_id: &str,
) -> Result<Option<KnowledgeRow>, sqlx::Error> {
    sqlx::query_as::<_, KnowledgeRow>(
        "UPDATE brain.knowledge
         SET content = COALESCE($1, content),
             confidence = COALESCE($2, confidence),
             embedding = CASE WHEN COALESCE($1, content) = content THEN embedding END,
             updated_at = $3
         WHERE id = $4 AND tenant_id = $5
         RETURNING *",
    )
    .bind(content)
    .bind(confidence)
    .bind(now_ms())
    .bind(id)
    .bind(tenant_id)
    .fetch_optional(pool)
    .await
}

/// Delete a knowledge entry by ID.
pub async fn delete_knowledge(
    pool: &PgPool,
    id: &str,
    tenant_id: &str,
) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM brain.knowledge WHERE id = $1 AND tenant_id = $2")
        .bind(id)
        .bind(tenant_id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}

/// Newest-first documents and the total. `personality_id` narrows to that
/// personality's documents plus the global ones.
pub async fn list_documents(
    pool: &PgPool,
    personality_id: Option<&str>,
    visibility: Option<&str>,
    limit: i64,
    offset: i64,
) -> Result<(Vec<DocumentRow>, i64), sqlx::Error> {
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM brain.documents
         WHERE ($1::text IS NULL OR personality_id = $1 OR personality_id IS NULL)
           AND ($2::text IS NULL OR visibility = $2)",
    )
    .bind(personality_id)
    .bind(visibility)
    .fetch_one(pool)
    .await?;
    let rows = sqlx::query_as::<_, DocumentRow>(
        "SELECT * FROM brain.documents
         WHERE ($1::text IS NULL OR personality_id = $1 OR personality_id IS NULL)
           AND ($2::text IS NULL OR visibility = $2)
         ORDER BY created_at DESC, id DESC LIMIT $3 OFFSET $4",
    )
    .bind(personality_id)
    .bind(visibility)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

pub async fn get_document(pool: &PgPool, id: &str) -> Result<Option<DocumentRow>, sqlx::Error> {
    sqlx::query_as::<_, DocumentRow>("SELECT * FROM brain.documents WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

/// A document about to be ingested.
pub struct NewDocument<'a> {
    pub personality_id: Option<&'a str>,
    pub title: &'a str,
    pub format: &'a str,
    pub visibility: &'a str,
}

/// Record a document as `processing`, before its chunks are learned.
pub async fn create_document(
    pool: &PgPool,
    doc: &NewDocument<'_>,
) -> Result<DocumentRow, sqlx::Error> {
    let now = now_ms();
    sqlx::query_as::<_, DocumentRow>(
        "INSERT INTO brain.documents
           (id, personality_id, title, format, visibility, status, chunk_count, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'processing', 0, $6, $6)
         RETURNING *",
    )
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(doc.personality_id)
    .bind(doc.title)
    .bind(doc.format)
    .bind(doc.visibility)
    .bind(now)
    .fetch_one(pool)
    .await
}

/// Record how ingestion ended: `ready` with its chunk count, or `error`.
pub async fn finish_document(
    pool: &PgPool,
    id: &str,
    outcome: Result<i32, &str>,
) -> Result<Option<DocumentRow>, sqlx::Error> {
    let (status, chunk_count, error_message) = match outcome {
        Ok(chunks) => ("ready", Some(chunks), None),
        Err(message) => ("error", None, Some(message)),
    };
    sqlx::query_as::<_, DocumentRow>(
        "UPDATE brain.documents
         SET status = $2, chunk_count = COALESCE($3, chunk_count), error_message = $4, updated_at = $5
         WHERE id = $1
         RETURNING *",
    )
    .bind(id)
    .bind(status)
    .bind(chunk_count)
    .bind(error_message)
    .bind(now_ms())
    .fetch_optional(pool)
    .await
}

/// Delete a document and the knowledge chunks learned from it, together.
pub async fn delete_document(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let mut tx = pool.begin().await?;
    // A prefix match, not LIKE: ids must not act as patterns.
    let chunks = format!("document:{id}:");
    // Entries that supersede a chunk would otherwise block its deletion.
    sqlx::query(
        "UPDATE brain.knowledge SET supersedes = NULL
         WHERE supersedes IN (SELECT id FROM brain.knowledge WHERE starts_with(source, $1))",
    )
    .bind(&chunks)
    .execute(&mut *tx)
    .await?;
    sqlx::query("DELETE FROM brain.knowledge WHERE starts_with(source, $1)")
        .bind(&chunks)
        .execute(&mut *tx)
        .await?;
    let deleted = sqlx::query("DELETE FROM brain.documents WHERE id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await?
        .rows_affected()
        > 0;
    tx.commit().await?;
    Ok(deleted)
}

/// Memories and knowledge entries without an embedding.
pub async fn count_unindexed(pool: &PgPool, tenant_id: &str) -> Result<(i64, i64), sqlx::Error> {
    sqlx::query_as(
        "SELECT (SELECT COUNT(*) FROM brain.memories WHERE tenant_id = $1 AND embedding IS NULL),
                (SELECT COUNT(*) FROM brain.knowledge WHERE tenant_id = $1 AND embedding IS NULL)",
    )
    .bind(tenant_id)
    .fetch_one(pool)
    .await
}

/// An entry to embed.
#[derive(Debug, sqlx::FromRow)]
pub struct UnindexedRow {
    pub id: String,
    pub content: String,
    pub personality_id: Option<String>,
}

/// The next entries of a kind without an embedding, those after the id `after`.
pub async fn list_unindexed(
    pool: &PgPool,
    tenant_id: &str,
    kind: EntryKind,
    after: &str,
    limit: i64,
) -> Result<Vec<UnindexedRow>, sqlx::Error> {
    let query = match kind {
        EntryKind::Memory => sqlx::query_as::<_, UnindexedRow>(
            "SELECT id, content, personality_id FROM brain.memories
             WHERE tenant_id = $1 AND embedding IS NULL AND id > $2 ORDER BY id LIMIT $3",
        ),
        EntryKind::Knowledge => sqlx::query_as::<_, UnindexedRow>(
            "SELECT id, content, personality_id FROM brain.knowledge
             WHERE tenant_id = $1 AND embedding IS NULL AND id > $2 ORDER BY id LIMIT $3",
        ),
    };
    query
        .bind(tenant_id)
        .bind(after)
        .bind(limit)
        .fetch_all(pool)
        .await
}

/// Delete the memories whose time is over, of every tenant; how many there were.
pub async fn delete_expired_memories(pool: &PgPool) -> Result<u64, sqlx::Error> {
    let deleted = sqlx::query(
        "DELETE FROM brain.memories
         WHERE expires_at < (EXTRACT(epoch FROM now()) * 1000)::bigint",
    )
    .execute(pool)
    .await?;
    Ok(deleted.rows_affected())
}

/// What a hit of the search by meaning shows of an entry.
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct EntryText {
    pub id: String,
    pub content: String,
    /// The type of a memory, the topic of a knowledge entry.
    pub label: String,
    pub source: String,
}

/// The entries `ids` of a kind, in no order. A memory that has expired, or an
/// entry deleted since the search, is left out.
pub async fn entry_texts(
    pool: &PgPool,
    tenant_id: &str,
    kind: EntryKind,
    ids: &[String],
) -> Result<Vec<EntryText>, sqlx::Error> {
    let query = match kind {
        EntryKind::Memory => sqlx::query_as::<_, EntryText>(
            "SELECT id, content, type AS label, source FROM brain.memories
             WHERE tenant_id = $1 AND id = ANY($2)
               AND (expires_at IS NULL OR expires_at > (EXTRACT(epoch FROM now()) * 1000)::bigint)",
        ),
        EntryKind::Knowledge => sqlx::query_as::<_, EntryText>(
            "SELECT id, content, topic AS label, source FROM brain.knowledge
             WHERE tenant_id = $1 AND id = ANY($2)",
        ),
    };
    query.bind(tenant_id).bind(ids).fetch_all(pool).await
}

/// How much the brain holds, in the TS `BrainStats` shape. `personality_id`
/// narrows to that personality's entries and the global ones.
pub async fn get_stats(
    pool: &PgPool,
    tenant_id: &str,
    personality_id: Option<&str>,
) -> Result<serde_json::Value, sqlx::Error> {
    let by_type: Vec<(String, i64)> = sqlx::query_as(
        "SELECT type, COUNT(*) FROM brain.memories
         WHERE tenant_id = $1 AND ($2::text IS NULL OR personality_id = $2 OR personality_id IS NULL)
         GROUP BY type",
    )
    .bind(tenant_id)
    .bind(personality_id)
    .fetch_all(pool)
    .await?;
    let (knowledge, skills): (i64, i64) = sqlx::query_as(
        "SELECT (SELECT COUNT(*) FROM brain.knowledge
                 WHERE tenant_id = $1
                   AND ($2::text IS NULL OR personality_id = $2 OR personality_id IS NULL)),
                (SELECT COUNT(*) FROM brain.skills)",
    )
    .bind(tenant_id)
    .bind(personality_id)
    .fetch_one(pool)
    .await?;
    Ok(serde_json::json!({
        "memories": {
            "total": by_type.iter().map(|(_, count)| count).sum::<i64>(),
            "byType": by_type.into_iter().collect::<std::collections::BTreeMap<_, _>>(),
        },
        "knowledge": { "total": knowledge },
        "skills": { "total": skills },
    }))
}

/// How much the memories are used, in the TS `CognitiveStats` shape: the five
/// most active by ACT-R activation, and the memories last recalled on each day
/// of the past week. The schema keeps no accesses of documents and no links
/// between memories, so there are none to report.
pub async fn get_cognitive_stats(
    pool: &PgPool,
    tenant_id: &str,
    personality_id: Option<&str>,
) -> Result<serde_json::Value, sqlx::Error> {
    const DAY_MS: i64 = 86_400_000;
    let now = now_ms();
    let top: Vec<(String, f64)> = sqlx::query_as(
        "SELECT id, ln(access_count + 1.0::float8)
                    - 0.5 * ln(GREATEST(($3::bigint - last_accessed_at) / 86400000.0::float8, 0.1)
                               / (access_count + 1)) AS activation
         FROM brain.memories
         WHERE tenant_id = $1 AND last_accessed_at IS NOT NULL
           AND ($2::text IS NULL OR personality_id = $2 OR personality_id IS NULL)
         ORDER BY activation DESC, id LIMIT 5",
    )
    .bind(tenant_id)
    .bind(personality_id)
    .bind(now)
    .fetch_all(pool)
    .await?;
    let trend: Vec<(String, i64)> = sqlx::query_as(
        "SELECT to_char(to_timestamp(last_accessed_at / 1000) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
                COUNT(*)
         FROM brain.memories
         WHERE tenant_id = $1 AND last_accessed_at > $3
           AND ($2::text IS NULL OR personality_id = $2 OR personality_id IS NULL)
         GROUP BY day ORDER BY day",
    )
    .bind(tenant_id)
    .bind(personality_id)
    .bind(now - 7 * DAY_MS)
    .fetch_all(pool)
    .await?;
    let top: Vec<_> = top
        .into_iter()
        .map(|(id, activation)| serde_json::json!({ "id": id, "activation": activation }))
        .collect();
    let trend: Vec<_> = trend
        .into_iter()
        .map(|(day, count)| serde_json::json!({ "day": day, "count": count }))
        .collect();
    Ok(serde_json::json!({
        "topMemories": top,
        "topDocuments": [],
        "associationCount": 0,
        "avgAssociationWeight": 0,
        "accessTrend": trend,
    }))
}

/// Touch a memory — increment access count and update last_accessed_at.
pub async fn touch_memory(pool: &PgPool, id: &str, tenant_id: &str) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE brain.memories SET access_count = access_count + 1, last_accessed_at = $1, updated_at = $1 WHERE id = $2 AND tenant_id = $3",
    )
    .bind(now_ms())
    .bind(id)
    .bind(tenant_id)
    .execute(pool)
    .await?;
    Ok(())
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_question_is_looked_for_by_its_words() {
        assert_eq!(
            like_patterns("What is the name of my dog, Dog?"),
            ["%name%", "%dog%"]
        );
        assert_eq!(
            like_patterns("Где моя собака"),
            ["%где%", "%моя%", "%собака%"]
        );
        assert_eq!(like_patterns("東京 が 好き"), ["%東京%", "%好き%"]);
        let long: String = (0..100).map(|i| format!("word{i} ")).collect();
        assert_eq!(like_patterns(&long).len(), MAX_KEYWORDS);
    }

    #[test]
    fn a_query_without_words_is_looked_for_as_a_whole() {
        assert_eq!(like_patterns(" 5% _\\ "), ["%5\\% \\_\\\\%"]);
        assert_eq!(like_patterns(""), ["%%"]);
    }
}
