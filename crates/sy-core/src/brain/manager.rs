//! BrainManager — orchestrates memory, knowledge, embedding, and vector search.
//!
//! Core methods:
//! - `remember()` — store a memory, embed it, index it in vector store
//! - `recall()` — hybrid semantic + full-text search with ACT-R ranking
//! - `learn()` — store a knowledge entry
//! - `query_knowledge()` — search knowledge entries
//! - `get_relevant_context()` — format retrieved items for prompt injection
//! - `semantic_search()` — entries by their meaning alone
//! - `reindex()` — embed the entries that have no vector
//! - `forget()` — delete a memory and its vector
//! - `ingest_text()` — chunk text and learn each chunk

use std::collections::HashMap;
use std::sync::Arc;

use sqlx::PgPool;
use tokio::sync::Mutex;
use tracing::{debug, info, warn};

use crate::brain::activation::{actr_activation, composite_score};
use crate::brain::chunker::{self, ChunkOptions};
use crate::brain::context;
use crate::brain::embedding::EmbeddingProvider;
use crate::brain::pg_vector::{check_dimensions, is_zero};
use crate::brain::vector::{EntryKind, VectorResult, VectorStore};
use crate::db::brain;

/// An entry that [`BrainManager::semantic_search`] found.
#[derive(Debug, Clone, serde::Serialize)]
pub struct SemanticHit {
    pub id: String,
    /// Cosine similarity.
    pub score: f32,
    pub content: String,
    /// `type` (`memory` or `knowledge`), `source`, `personalityId`, and the
    /// `memoryType` or `topic`: what the TypeScript gateway sends as well.
    pub metadata: serde_json::Value,
}

/// Configuration for the brain manager.
pub struct BrainConfig {
    /// Maximum number of memories per tenant. Default: 10_000.
    pub max_memories: i64,
    /// Maximum content length in characters. Default: 4_096.
    pub max_content_length: usize,
    /// Number of memories to include in prompt context. Default: 10.
    pub context_window_memories: usize,
    /// Similarity threshold for vector search. Default: 0.3.
    pub similarity_threshold: f32,
    /// Chunking options for document ingestion.
    pub chunk_options: ChunkOptions,
}

impl Default for BrainConfig {
    fn default() -> Self {
        Self {
            max_memories: 10_000,
            max_content_length: 4_096,
            context_window_memories: 10,
            similarity_threshold: 0.3,
            chunk_options: ChunkOptions::default(),
        }
    }
}

/// The brain manager — orchestrates cognitive operations.
pub struct BrainManager<E: EmbeddingProvider, V: VectorStore> {
    pool: PgPool,
    tenant_id: String,
    config: BrainConfig,
    embedding: E,
    vector_store: V,
    /// Held by the reindexing that is running.
    reindexing: Arc<Mutex<()>>,
}

impl<E: EmbeddingProvider, V: VectorStore> BrainManager<E, V> {
    /// Create a new brain manager.
    pub fn new(
        pool: PgPool,
        tenant_id: String,
        config: BrainConfig,
        embedding: E,
        vector_store: V,
    ) -> Self {
        Self {
            pool,
            tenant_id,
            config,
            embedding,
            vector_store,
            reindexing: Arc::default(),
        }
    }

    fn check_length(&self, content: &str) -> Result<(), BrainError> {
        let (len, max) = (content.chars().count(), self.config.max_content_length);
        if len > max {
            return Err(BrainError::ContentTooLong { len, max });
        }
        Ok(())
    }

    /// Store a memory, embed it, and index it in the vector store.
    pub async fn remember(
        &self,
        memory_type: &str,
        content: &str,
        source: &str,
        context: &serde_json::Value,
        importance: f64,
        personality_id: Option<&str>,
    ) -> Result<brain::MemoryRow, BrainError> {
        self.check_length(content)?;

        let id = uuid::Uuid::now_v7().to_string();

        // Store in PostgreSQL
        let row = brain::insert_memory(
            &self.pool,
            &id,
            memory_type,
            content,
            source,
            context,
            importance,
            personality_id,
            &self.tenant_id,
        )
        .await
        .map_err(|e| BrainError::Storage(e.to_string()))?;

        self.index(EntryKind::Memory, &id, content, personality_id)
            .await;

        debug!(id, memory_type, "memory stored");
        Ok(row)
    }

    /// Change a memory (`None` leaves a field as it is) and index its new
    /// content; `None` when there is no such memory.
    pub async fn revise_memory(
        &self,
        id: &str,
        content: Option<&str>,
        importance: Option<f64>,
        context: Option<&serde_json::Value>,
    ) -> Result<Option<brain::MemoryRow>, BrainError> {
        if let Some(content) = content {
            self.check_length(content)?;
        }
        let row = brain::update_memory(
            &self.pool,
            id,
            content,
            importance,
            context,
            &self.tenant_id,
        )
        .await
        .map_err(|e| BrainError::Storage(e.to_string()))?;
        if let (Some(row), Some(content)) = (&row, content) {
            self.index(
                EntryKind::Memory,
                id,
                content,
                row.personality_id.as_deref(),
            )
            .await;
        }
        Ok(row)
    }

    /// Recall memories using hybrid semantic + full-text search.
    ///
    /// 1. Embed the query and search the vector store
    /// 2. Search for the words of the query in PostgreSQL
    /// 3. Merge results using Reciprocal Rank Fusion (RRF)
    /// 4. Rank by composite score (content match + ACT-R activation)
    ///
    /// `personality_id` narrows to that personality's memories and the global
    /// ones, `types` to memories of those types.
    pub async fn recall(
        &self,
        query: &str,
        limit: usize,
        personality_id: Option<&str>,
        types: Option<&[&str]>,
    ) -> Result<Vec<ScoredMemory>, BrainError> {
        let vector = self.query_vector(query).await;
        self.rank_memories(query, vector.as_deref(), limit, personality_id, types)
            .await
    }

    /// [`Self::recall`] with the query already embedded.
    async fn rank_memories(
        &self,
        query: &str,
        vector: Option<&[f32]>,
        limit: usize,
        personality_id: Option<&str>,
        types: Option<&[&str]>,
    ) -> Result<Vec<ScoredMemory>, BrainError> {
        let vector_results = self
            .nearest_if_any(vector, EntryKind::Memory, personality_id, limit)
            .await;

        // Full-text search path
        let fts_results = brain::search_memories(
            &self.pool,
            &self.tenant_id,
            query,
            types,
            personality_id,
            limit as i64,
        )
        .await
        .map_err(|e| BrainError::Storage(e.to_string()))?;

        // Build scored results from vector matches
        let mut scored: Vec<ScoredMemory> = Vec::new();
        let mut seen_ids = std::collections::HashSet::new();

        for vr in &vector_results {
            if let Ok(Some(mem)) = brain::get_memory(&self.pool, &vr.id, &self.tenant_id).await
                // The vector index knows no types.
                && types.is_none_or(|types| types.contains(&mem.r#type.as_str()))
            {
                let age_days = age_in_days(mem.created_at);
                let activation = actr_activation(mem.access_count as u32, age_days);
                let score = composite_score(
                    vr.score as f64,
                    activation,
                    0.0, // hebbian boost (not implemented yet)
                    0.0, // salience (not implemented yet)
                    mem.importance.max(0.1),
                );

                seen_ids.insert(mem.id.clone());
                scored.push(ScoredMemory {
                    memory: mem,
                    score,
                    source: MatchSource::Vector,
                });
            }
        }

        // Merge FTS results (RRF: add rank-based score for FTS hits)
        for (rank, mem) in fts_results.iter().enumerate() {
            if seen_ids.contains(&mem.id) {
                // Already in vector results — boost the existing score
                if let Some(existing) = scored.iter_mut().find(|s| s.memory.id == mem.id) {
                    let rrf_bonus = 1.0 / (60.0 + rank as f64);
                    existing.score += rrf_bonus;
                    existing.source = MatchSource::Hybrid;
                }
            } else {
                let age_days = age_in_days(mem.created_at);
                let activation = actr_activation(mem.access_count as u32, age_days);
                let rrf_score = 1.0 / (60.0 + rank as f64);
                let score =
                    composite_score(rrf_score, activation, 0.0, 0.0, mem.importance.max(0.1));
                scored.push(ScoredMemory {
                    memory: mem.clone(),
                    score,
                    source: MatchSource::FullText,
                });
            }
        }

        // Sort by composite score descending
        scored.sort_by(|a, b| {
            b.score
                .partial_cmp(&a.score)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        scored.truncate(limit);

        // Touch accessed memories (update access count + last_accessed_at)
        for sm in &scored {
            let _ = brain::touch_memory(&self.pool, &sm.memory.id, &self.tenant_id).await;
        }

        Ok(scored)
    }

    /// Store a knowledge entry.
    pub async fn learn(
        &self,
        topic: &str,
        content: &str,
        source: &str,
        confidence: f64,
        personality_id: Option<&str>,
    ) -> Result<brain::KnowledgeRow, BrainError> {
        self.check_length(content)?;

        let id = uuid::Uuid::now_v7().to_string();
        let row = brain::insert_knowledge(
            &self.pool,
            &id,
            topic,
            content,
            source,
            confidence,
            personality_id,
            &self.tenant_id,
        )
        .await
        .map_err(|e| BrainError::Storage(e.to_string()))?;

        self.index(EntryKind::Knowledge, &id, content, personality_id)
            .await;

        debug!(id, topic, "knowledge stored");
        Ok(row)
    }

    /// Change a knowledge entry (`None` leaves a field as it is) and index its
    /// new content; `None` when there is no such entry.
    pub async fn revise_knowledge(
        &self,
        id: &str,
        content: Option<&str>,
        confidence: Option<f64>,
    ) -> Result<Option<brain::KnowledgeRow>, BrainError> {
        if let Some(content) = content {
            self.check_length(content)?;
        }
        let row = brain::update_knowledge(&self.pool, id, content, confidence, &self.tenant_id)
            .await
            .map_err(|e| BrainError::Storage(e.to_string()))?;
        if let (Some(row), Some(content)) = (&row, content) {
            self.index(
                EntryKind::Knowledge,
                id,
                content,
                row.personality_id.as_deref(),
            )
            .await;
        }
        Ok(row)
    }

    /// Search knowledge entries.
    pub async fn query_knowledge(
        &self,
        query: &str,
        personality_id: Option<&str>,
        limit: usize,
    ) -> Result<Vec<brain::KnowledgeRow>, BrainError> {
        brain::query_knowledge(
            &self.pool,
            &self.tenant_id,
            query,
            personality_id,
            limit as i64,
        )
        .await
        .map_err(|e| BrainError::Storage(e.to_string()))
    }

    /// Knowledge about the query: what the vector search and the word search
    /// find, merged by Reciprocal Rank Fusion.
    async fn relevant_knowledge(
        &self,
        query: &str,
        vector: Option<&[f32]>,
        limit: usize,
        personality_id: Option<&str>,
    ) -> Result<Vec<brain::KnowledgeRow>, BrainError> {
        let hits = self
            .nearest_if_any(vector, EntryKind::Knowledge, personality_id, limit)
            .await;
        let mut by_meaning = Vec::with_capacity(limit);
        for hit in hits.iter().take(limit) {
            by_meaning.extend(
                brain::get_knowledge(&self.pool, &hit.id, &self.tenant_id)
                    .await
                    .map_err(|e| BrainError::Storage(e.to_string()))?,
            );
        }
        let by_words = self.query_knowledge(query, personality_id, limit).await?;

        let mut merged: Vec<(brain::KnowledgeRow, f64)> = Vec::new();
        for found in [by_meaning, by_words] {
            for (rank, row) in found.into_iter().enumerate() {
                let score = 1.0 / (60.0 + rank as f64);
                match merged.iter_mut().find(|(known, _)| known.id == row.id) {
                    Some((_, total)) => *total += score,
                    None => merged.push((row, score)),
                }
            }
        }
        merged.sort_by(|a, b| b.1.total_cmp(&a.1));
        merged.truncate(limit);
        Ok(merged.into_iter().map(|(row, _)| row).collect())
    }

    /// What the brain knows about a message, as a section of the system
    /// prompt; empty when it knows nothing.
    pub async fn get_relevant_context(
        &self,
        query: &str,
        personality_id: Option<&str>,
    ) -> Result<String, BrainError> {
        let limit = self.config.context_window_memories / 2;
        let vector = self.query_vector(query).await;
        let memories = self
            .rank_memories(query, vector.as_deref(), limit, personality_id, None)
            .await?;
        let knowledge = self
            .relevant_knowledge(query, vector.as_deref(), limit, personality_id)
            .await?;
        Ok(context::compose(
            memories.iter().map(|found| &found.memory),
            &knowledge,
        ))
    }

    /// The entries of these kinds whose meaning is closest to the query, best
    /// first. Unlike the other searches it has no words to fall back on, so it
    /// fails when the query cannot be embedded.
    pub async fn semantic_search(
        &self,
        query: &str,
        kinds: &[EntryKind],
        personality_id: Option<&str>,
        limit: usize,
        threshold: Option<f32>,
    ) -> Result<Vec<SemanticHit>, BrainError> {
        let vector = self.embed_query(query).await?;
        let threshold = threshold.unwrap_or(self.config.similarity_threshold);
        let mut hits = Vec::new();
        for kind in kinds {
            let nearest = self
                .nearest(&vector, *kind, personality_id, limit, threshold)
                .await?;
            hits.extend(self.with_text(*kind, nearest).await?);
        }
        hits.sort_by(|a, b| b.score.total_cmp(&a.score));
        hits.truncate(limit);
        Ok(hits)
    }

    /// The hits with the text of their entries.
    async fn with_text(
        &self,
        kind: EntryKind,
        hits: Vec<VectorResult>,
    ) -> Result<Vec<SemanticHit>, BrainError> {
        let ids: Vec<String> = hits.iter().map(|hit| hit.id.clone()).collect();
        let mut texts: HashMap<_, _> = brain::entry_texts(&self.pool, &self.tenant_id, kind, &ids)
            .await
            .map_err(|e| BrainError::Storage(e.to_string()))?
            .into_iter()
            .map(|text| (text.id.clone(), text))
            .collect();
        let label = match kind {
            EntryKind::Memory => "memoryType",
            EntryKind::Knowledge => "topic",
        };
        Ok(hits
            .into_iter()
            .filter_map(|hit| {
                let text = texts.remove(&hit.id)?;
                let mut metadata = serde_json::json!({
                    "type": kind.as_str(),
                    "source": text.source,
                    "personalityId": hit.metadata["personalityId"],
                });
                metadata[label] = text.label.into();
                Some(SemanticHit {
                    id: hit.id,
                    score: hit.score,
                    content: text.content,
                    metadata,
                })
            })
            .collect())
    }

    /// Embed the memories and knowledge entries that have no vector: they were
    /// stored without an embedding provider, or while it was down. The work
    /// goes on in the background; returned is how many of each wait for it.
    pub async fn reindex(self: &Arc<Self>) -> Result<(i64, i64), BrainError>
    where
        E: 'static,
        V: 'static,
    {
        // Found out now, a provider that cannot index is an answer; later it
        // would be a line in the log.
        check_dimensions(&self.embed_query("reindex").await?)
            .map_err(|e| BrainError::VectorStore(e.to_string()))?;
        let waiting = brain::count_unindexed(&self.pool, &self.tenant_id)
            .await
            .map_err(|e| BrainError::Storage(e.to_string()))?;
        // One that is still running gets to them as well.
        if let Ok(running) = Arc::clone(&self.reindexing).try_lock_owned() {
            let brain = Arc::clone(self);
            tokio::spawn(async move {
                let _running = running;
                for kind in [EntryKind::Memory, EntryKind::Knowledge] {
                    match brain.index_missing(kind).await {
                        Ok(indexed) => info!(kind = kind.as_str(), indexed, "brain reindexed"),
                        Err(e) => warn!(kind = kind.as_str(), error = %e, "reindexing stopped"),
                    }
                }
            });
        }
        Ok(waiting)
    }

    /// Embed the entries of a kind that have no vector; how many got one.
    async fn index_missing(&self, kind: EntryKind) -> Result<usize, BrainError> {
        let mut indexed = 0;
        let mut after = String::new();
        loop {
            let batch =
                brain::list_unindexed(&self.pool, &self.tenant_id, kind, &after, REINDEX_BATCH)
                    .await
                    .map_err(|e| BrainError::Storage(e.to_string()))?;
            let Some(last) = batch.last() else {
                return Ok(indexed);
            };
            after.clone_from(&last.id);
            let texts: Vec<String> = batch.iter().map(|row| row.content.clone()).collect();
            let vectors = self
                .embedding
                .embed(&texts)
                .await
                .map_err(|e| BrainError::Embedding(e.to_string()))?;
            for (row, vector) in batch.iter().zip(vectors) {
                let metadata = self.metadata(kind, &row.content, row.personality_id.as_deref());
                match self.vector_store.insert(&row.id, &vector, metadata).await {
                    Ok(()) => indexed += 1,
                    // It may have been edited or deleted in the meantime.
                    Err(e) => warn!(id = row.id, error = %e, "entry not indexed"),
                }
            }
        }
    }

    /// Delete a memory and its vector index entry.
    pub async fn forget(&self, id: &str) -> Result<bool, BrainError> {
        let deleted = brain::delete_memory(&self.pool, id, &self.tenant_id)
            .await
            .map_err(|e| BrainError::Storage(e.to_string()))?;

        if deleted {
            let _ = self.vector_store.delete(id).await;
        }

        Ok(deleted)
    }

    /// Learn a document's text as knowledge chunks (the TS `chunkAndLearn`):
    /// each chunk's topic is `{title} [chunk n]` and its source
    /// `document:{document_id}:chunk{i}`, so deleting the document finds them.
    /// A piece that fails to store is logged and skipped.
    pub async fn learn_document(
        &self,
        document_id: &str,
        title: &str,
        text: &str,
        personality_id: Option<&str>,
    ) -> LearnedDocument {
        // Pieces stay well inside the content limit even for multi-byte text.
        let max_piece = DOCUMENT_PIECE_BYTES.min(self.config.max_content_length);
        let chunks = chunker::chunk(
            text,
            Some(ChunkOptions {
                max_tokens: self.config.chunk_options.max_tokens,
                overlap_fraction: self.config.chunk_options.overlap_fraction,
            }),
        );
        let texts: Vec<&str> = if chunks.is_empty() {
            vec![text]
        } else {
            chunks.iter().map(|c| c.text.as_str()).collect()
        };

        let mut learned = LearnedDocument {
            chunks: chunks.len(),
            pieces: 0,
            failed: 0,
        };
        for piece in texts
            .iter()
            .flat_map(|t| split_at_char_boundaries(t, max_piece))
        {
            let index = learned.pieces;
            learned.pieces += 1;
            let topic = format!("{title} [chunk {}]", index + 1);
            let source = format!("document:{document_id}:chunk{index}");
            if let Err(e) = self
                .learn(&topic, piece, &source, 0.9, personality_id)
                .await
            {
                learned.failed += 1;
                warn!(document_id, chunk = index, error = %e, "failed to learn document chunk");
            }
        }
        debug!(
            document_id,
            chunks = learned.chunks,
            pieces = learned.pieces,
            "document learned"
        );
        learned
    }

    // ── Private helpers ──────────────────────────────────────────────

    fn metadata(
        &self,
        kind: EntryKind,
        content: &str,
        personality_id: Option<&str>,
    ) -> serde_json::Value {
        serde_json::json!({
            "kind": kind.as_str(),
            "content": content,
            "personalityId": personality_id,
            "tenantId": self.tenant_id,
        })
    }

    /// Index an entry that was stored. One that cannot be is still found by
    /// its words, and [`Self::reindex`] tries it again.
    async fn index(&self, kind: EntryKind, id: &str, content: &str, personality_id: Option<&str>) {
        let indexed = async {
            let vectors = self
                .embedding
                .embed(&[content.to_string()])
                .await
                .map_err(|e| BrainError::Embedding(e.to_string()))?;
            if let Some(vector) = vectors.first() {
                self.vector_store
                    .insert(id, vector, self.metadata(kind, content, personality_id))
                    .await
                    .map_err(|e| BrainError::VectorStore(e.to_string()))?;
            }
            Ok::<_, BrainError>(())
        }
        .await;
        if let Err(e) = indexed {
            warn!(id, kind = kind.as_str(), error = %e, "entry not indexed");
        }
    }

    async fn embed_query(&self, query: &str) -> Result<Vec<f32>, BrainError> {
        let vectors = self
            .embedding
            .embed(&[query.to_string()])
            .await
            .map_err(|e| BrainError::Embedding(e.to_string()))?;
        let vector = vectors
            .into_iter()
            .next()
            .ok_or_else(|| BrainError::Embedding("no embedding returned".to_string()))?;
        // What the stand-in for a missing provider returns.
        if is_zero(&vector) {
            return Err(BrainError::NoEmbeddings);
        }
        Ok(vector)
    }

    /// The vector to search with; without one only the words of the query
    /// count.
    async fn query_vector(&self, query: &str) -> Option<Vec<f32>> {
        match self.embed_query(query).await {
            Ok(vector) => Some(vector),
            Err(BrainError::NoEmbeddings) => None,
            Err(e) => {
                warn!(error = %e, "query not embedded, searching for its words only");
                None
            }
        }
    }

    /// The nearest entries of a kind that belong to the personality or to
    /// nobody; [`SPARE_VECTOR_HITS`] more than `limit` if they are there.
    async fn nearest(
        &self,
        vector: &[f32],
        kind: EntryKind,
        personality_id: Option<&str>,
        limit: usize,
        threshold: f32,
    ) -> Result<Vec<VectorResult>, BrainError> {
        let mut hits = self
            .vector_store
            .search(vector, kind, limit + SPARE_VECTOR_HITS, threshold)
            .await
            .map_err(|e| BrainError::VectorStore(e.to_string()))?;
        hits.retain(|hit| {
            let owner = hit.metadata["personalityId"].as_str();
            personality_id.is_none() || owner.is_none() || owner == personality_id
        });
        Ok(hits)
    }

    /// [`Self::nearest`] for a search that has the words to fall back on.
    async fn nearest_if_any(
        &self,
        vector: Option<&[f32]>,
        kind: EntryKind,
        personality_id: Option<&str>,
        limit: usize,
    ) -> Vec<VectorResult> {
        let Some(vector) = vector else {
            return Vec::new();
        };
        let threshold = self.config.similarity_threshold;
        self.nearest(vector, kind, personality_id, limit, threshold)
            .await
            .unwrap_or_else(|e| {
                warn!(error = %e, "vector search failed, searching for words only");
                Vec::new()
            })
    }
}

/// Vector hits asked for beyond the limit, to make up for the ones that turn
/// out to be another personality's or of another type.
const SPARE_VECTOR_HITS: usize = 30;

/// Entries embedded with one request when reindexing.
const REINDEX_BATCH: i64 = 64;

/// How learning a document's text went.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LearnedDocument {
    /// Chunks the text split into (the document's `chunkCount`).
    pub chunks: usize,
    /// Knowledge entries attempted: chunks, split further to fit the limit.
    pub pieces: usize,
    /// Pieces that could not be stored.
    pub failed: usize,
}

/// Largest document piece stored as one knowledge entry (the TS gateway
/// capped pieces at 3,200 characters; bytes are the stricter bound here).
const DOCUMENT_PIECE_BYTES: usize = 3_200;

/// Split `text` into pieces of at most `max_bytes`, never inside a character.
fn split_at_char_boundaries(text: &str, max_bytes: usize) -> Vec<&str> {
    // A character is at most four bytes, so every cut makes progress.
    let max_bytes = max_bytes.max(4);
    let mut pieces = Vec::new();
    let mut rest = text;
    while rest.len() > max_bytes {
        let mut cut = max_bytes;
        while !rest.is_char_boundary(cut) {
            cut -= 1;
        }
        pieces.push(&rest[..cut]);
        rest = &rest[cut..];
    }
    if !rest.is_empty() {
        pieces.push(rest);
    }
    pieces
}

/// A memory with its composite relevance score.
#[derive(Debug, Clone)]
pub struct ScoredMemory {
    pub memory: brain::MemoryRow,
    pub score: f64,
    pub source: MatchSource,
}

/// How a memory was matched during recall.
#[derive(Debug, Clone, Copy)]
pub enum MatchSource {
    Vector,
    FullText,
    Hybrid,
}

/// Brain error type.
#[derive(Debug, thiserror::Error)]
pub enum BrainError {
    #[error("storage error: {0}")]
    Storage(String),
    #[error("embedding error: {0}")]
    Embedding(String),
    #[error("no embedding provider is configured")]
    NoEmbeddings,
    #[error("vector store error: {0}")]
    VectorStore(String),
    #[error("content too long: {len} chars (max {max})")]
    ContentTooLong { len: usize, max: usize },
}

/// Helper: compute age in days from a millisecond timestamp.
fn age_in_days(created_at_ms: i64) -> f64 {
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64;
    let elapsed_ms = (now_ms - created_at_ms).max(0);
    elapsed_ms as f64 / (1000.0 * 60.0 * 60.0 * 24.0)
}

#[cfg(test)]
mod tests {
    use super::split_at_char_boundaries;

    #[test]
    fn pieces_respect_the_limit_and_character_boundaries() {
        assert_eq!(split_at_char_boundaries("abcdef", 4), vec!["abcd", "ef"]);
        assert_eq!(split_at_char_boundaries("", 4), Vec::<&str>::new());
        // "é" is two bytes: never split inside it.
        let text = "aé".repeat(3);
        let pieces = split_at_char_boundaries(&text, 4);
        assert!(pieces.iter().all(|p| p.len() <= 4));
        assert_eq!(pieces.concat(), text);
        // A zero limit still makes progress.
        assert_eq!(split_at_char_boundaries("xyz", 0), vec!["xyz"]);
    }
}
