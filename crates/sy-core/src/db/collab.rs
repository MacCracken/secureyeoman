//! Texts being edited together — `soul.collab_docs`, one Yjs state each, in
//! the format the TS gateway stored them in.

use std::fmt;

use sqlx::PgPool;
use tokio::task::spawn_blocking;

use super::{skills, soul};
use crate::collab::{Document, MAX_STATE_BYTES, Refused};

/// A document whose state is larger than this when nobody has it open starts
/// over without its history, which only ever grows and would leave no room for
/// further edits.
const MAX_KEPT_BYTES: usize = MAX_STATE_BYTES / 2;

/// A text that can be edited together.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum DocId {
    /// The system prompt of a personality.
    Personality(String),
    /// The instructions of a skill.
    Skill(String),
}

impl DocId {
    /// `personality:<uuid>` or `skill:<uuid>`.
    pub fn parse(doc_id: &str) -> Option<Self> {
        let (kind, id) = doc_id.split_once(':')?;
        // In lower case, as ids are stored: one text must not get two documents.
        let is_uuid = id.len() == 36
            && id
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b'-'));
        match kind {
            "personality" if is_uuid => Some(Self::Personality(id.into())),
            "skill" if is_uuid => Some(Self::Skill(id.into())),
            _ => None,
        }
    }

    /// What the text is called in the document.
    pub fn text_name(&self) -> &'static str {
        match self {
            Self::Personality(_) => "systemPrompt",
            Self::Skill(_) => "instructions",
        }
    }

    /// The text outside of the document, and when its owner was last changed.
    async fn source(&self, pool: &PgPool) -> Result<Option<(String, i64)>, sqlx::Error> {
        Ok(match self {
            Self::Personality(id) => soul::get_personality(pool, id, "default")
                .await?
                .map(|p| (p.system_prompt, p.updated_at)),
            Self::Skill(id) => skills::get_skill(pool, id)
                .await?
                .map(|s| (s.instructions, s.updated_at)),
        })
    }
}

impl fmt::Display for DocId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Personality(id) => write!(f, "personality:{id}"),
            Self::Skill(id) => write!(f, "skill:{id}"),
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum CollabError {
    #[error(transparent)]
    Database(#[from] sqlx::Error),
    /// Neither the document nor the text it is of exists.
    #[error("no such document")]
    NotFound,
    #[error("the stored document cannot be used: {0}")]
    Stored(#[from] Refused),
}

/// The state of a document, to start editing it.
///
/// The first to open a document stores it, with the text as it is; everybody
/// who opens it later, on whichever server, gets that history, or their edits
/// could not be merged. A document whose text was meanwhile changed elsewhere
/// (saved without it, or by a tool) takes over that text: editing on from the
/// old one would undo the change. One with too long a history starts over from
/// its text; a server that has it open still learns of that when it saves.
pub async fn open(pool: &PgPool, doc: &DocId) -> Result<Vec<u8>, CollabError> {
    let Some((text, changed_at)) = doc.source(pool).await? else {
        return Err(CollabError::NotFound);
    };
    let name = doc.text_name();
    let seed = Document::seed(name, &text).state();
    let mut tx = pool.begin().await?;
    sqlx::query(
        "INSERT INTO soul.collab_docs (doc_id, state, updated_at) VALUES ($1, $2, $3)
         ON CONFLICT (doc_id) DO NOTHING",
    )
    .bind(doc.to_string())
    .bind(&seed)
    .bind(now_ms())
    .execute(&mut *tx)
    .await?;
    let (stored, stored_at): (Vec<u8>, i64) = sqlx::query_as(
        "SELECT state, updated_at FROM soul.collab_docs WHERE doc_id = $1 FOR UPDATE",
    )
    .bind(doc.to_string())
    .fetch_one(&mut *tx)
    .await?;

    let (state, changed) = off_the_workers(move || {
        let mut document = Document::read(name, &stored)?;
        if document.is_blank() {
            return Ok((seed, true));
        }
        let (newer, too_long) = (changed_at > stored_at, stored.len() > MAX_KEPT_BYTES);
        if !newer && !too_long {
            return Ok((stored, false));
        }
        let edited = document.text().unwrap_or_else(|| text.clone());
        let outdated = newer && edited != text;
        if too_long {
            let text = if outdated { text } else { edited };
            return Ok((Document::seed(name, &text).state(), true));
        }
        if outdated {
            document.replace_text(&text);
            return Ok((document.state(), true));
        }
        Ok((stored, false))
    })
    .await?;
    if changed {
        store(&mut tx, doc, &state).await?;
    }
    tx.commit().await?;
    Ok(state)
}

/// Store `state` and return what is stored then: another server may have saved
/// edits of its own meanwhile, and the two are merged. If it started the
/// document over there is nothing left to merge with, and the new one stays.
pub async fn save(pool: &PgPool, doc: &DocId, state: Vec<u8>) -> Result<Vec<u8>, CollabError> {
    let mut tx = pool.begin().await?;
    let inserted = sqlx::query(
        "INSERT INTO soul.collab_docs (doc_id, state, updated_at) VALUES ($1, $2, $3)
         ON CONFLICT (doc_id) DO NOTHING",
    )
    .bind(doc.to_string())
    .bind(&state)
    .bind(now_ms())
    .execute(&mut *tx)
    .await?;
    if inserted.rows_affected() > 0 {
        tx.commit().await?;
        return Ok(state);
    }
    let stored: Vec<u8> =
        sqlx::query_scalar("SELECT state FROM soul.collab_docs WHERE doc_id = $1 FOR UPDATE")
            .bind(doc.to_string())
            .fetch_one(&mut *tx)
            .await?;
    let name = doc.text_name();
    let (merged, changed) =
        off_the_workers(move || match Document::read(name, &stored)?.merge(&state) {
            Ok(Some(merged)) => Ok((merged.state(), true)),
            Ok(None) | Err(Refused::Unrelated) => Ok((stored, false)),
            Err(e) => Err(e),
        })
        .await?;
    if changed {
        store(&mut tx, doc, &merged).await?;
    }
    tx.commit().await?;
    Ok(merged)
}

async fn store(tx: &mut sqlx::PgConnection, doc: &DocId, state: &[u8]) -> Result<(), sqlx::Error> {
    sqlx::query("UPDATE soul.collab_docs SET state = $2, updated_at = $3 WHERE doc_id = $1")
        .bind(doc.to_string())
        .bind(state)
        .bind(now_ms())
        .execute(tx)
        .await?;
    Ok(())
}

/// Merging is quick for a text somebody wrote, but takes a while for a large
/// state made to be costly.
async fn off_the_workers<T: Send + 'static>(
    merge: impl FnOnce() -> Result<T, Refused> + Send + 'static,
) -> Result<T, Refused> {
    match spawn_blocking(merge).await {
        Ok(merged) => merged,
        Err(panicked) => std::panic::resume_unwind(panicked.into_panic()),
    }
}

/// What to call a user among the others who edit a document.
pub async fn display_name(pool: &PgPool, user_id: &str) -> Result<Option<String>, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT COALESCE(
             (SELECT NULLIF(name, '') FROM soul.users WHERE id = $1),
             (SELECT NULLIF(display_name, '') FROM auth.users WHERE id = $1))",
    )
    .bind(user_id)
    .fetch_one(pool)
    .await
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn documents_are_named_after_what_they_are_the_text_of() {
        let id = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
        for (doc_id, text) in [("personality", "systemPrompt"), ("skill", "instructions")] {
            let doc_id = format!("{doc_id}:{id}");
            let doc = DocId::parse(&doc_id).expect("a document");
            assert_eq!((doc.to_string(), doc.text_name()), (doc_id, text));
        }
        let upper = id.to_uppercase();
        for refused in [
            &format!("workflow:{id}"),
            &format!("personality:{upper}"),
            "personality:not-a-uuid",
            "personality:",
            "file:notes.md",
            "file:/etc/passwd",
            id,
        ] {
            assert_eq!(DocId::parse(refused), None, "{refused}");
        }
    }
}
