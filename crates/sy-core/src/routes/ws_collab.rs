//! Editing a text together: the system prompt of a personality or the
//! instructions of a skill, as a Yjs document.
//!
//! GET /ws/collab/{docId} — WebSocket upgrade with JWT auth via
//! Sec-WebSocket-Protocol (see `ws_auth`), docId as in [`DocId::parse`]. Joining
//! requires write access to the text, so whoever may only read cannot change it
//! here either.
//!
//! Messages are binary: a kind, for `SYNC` a step, and the payload.
//!
//! - `STEP1`: a state vector, which asks for whatever is missing from it. The
//!   server sends its own when a client joins.
//! - `STEP2`: the answer. The server sends the whole document unasked when a
//!   client joins, or when it finds the client editing another document.
//! - `UPDATE`: an edit. The dashboard always sends its whole state, and takes
//!   one that has nothing in common with its own for another document, so the
//!   server passes on whole states as well.
//! - `AWARENESS`: from the server who else is there, as JSON. What clients
//!   send is passed on as it is.
//!
//! The server holds a document for as long as somebody has it open and saves it
//! while it is edited. Another server may do the same with the same document:
//! their edits meet whenever one of them saves (`db::collab::save`).
//!
//! Limits: a message, a document, documents that are open, clients that edit
//! one. Nothing queues up for a client that reads slowly: it is sent the
//! document as it is by then, or dropped if it stops reading (see `ws_conn`).

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use axum::Router;
use axum::body::Bytes;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use sqlx::PgPool;
use tokio::sync::{Notify, broadcast, watch};
use tokio::task::spawn_blocking;
use tokio::time::{sleep, timeout};
use tracing::{debug, error, warn};

use crate::auth::principal::access_lost;
use crate::collab::{Document, MAX_STATE_BYTES, Refused, read_known};
use crate::db::collab::{self, CollabError, DocId};
use crate::routes::ws_auth;
use crate::routes::ws_conn::{self, CLOSE_TRY_AGAIN, Connection};
use crate::state::AppState;

/// Kinds of messages, and the steps of the first.
const SYNC: u8 = 0;
const AWARENESS: u8 = 1;
const STEP1: u8 = 0;
const STEP2: u8 = 1;
const UPDATE: u8 = 2;

/// Largest message a client may send.
const MAX_MESSAGE_BYTES: usize = 1024 * 1024;
/// Largest awareness message that is passed on: a cursor, a selection.
const MAX_AWARENESS_BYTES: usize = 16 * 1024;
/// Bytes buffered in a client's socket.
const MAX_QUEUED_BYTES: usize = 4 * 1024 * 1024;
/// Documents open at a time; twice as many as one user has connections.
const MAX_DOCUMENTS: usize = 256;
const MAX_CLIENTS_PER_DOCUMENT: usize = 32;

/// How long an edit may wait to be saved together with the next ones.
const SAVE_DELAY: Duration = Duration::from_secs(2);
const SAVE_RETRY: Duration = Duration::from_secs(10);

/// Close codes for a refused document, as the TS gateway or HTTP has them.
const CLOSE_INVALID_ID: u16 = 4400;
const CLOSE_NOT_FOUND: u16 = 4404;
const CLOSE_TOO_LARGE: u16 = 1009;
const CLOSE_UNUSABLE: u16 = 1011;

/// Told apart by color in the dashboard.
const COLORS: [&str; 8] = [
    "#6366f1", "#ec4899", "#f59e0b", "#10b981", "#3b82f6", "#ef4444", "#8b5cf6", "#14b8a6",
];

/// Source of per-connection numbers.
static NEXT_CLIENT: AtomicU64 = AtomicU64::new(1);

/// A document as of some edit.
#[derive(Clone)]
struct Revision {
    /// Counts from the one that was loaded.
    number: u64,
    /// The message that tells a client about it.
    message: Bytes,
}

impl Revision {
    fn new(number: u64, state: &[u8]) -> Self {
        let message = message(&[SYNC, UPDATE], state);
        Self { number, message }
    }

    fn state(&self) -> Bytes {
        self.message.slice(2..)
    }
}

/// Somebody editing a document.
struct Editor {
    client: u64,
    client_id: String,
    name: String,
}

/// A document somebody has open.
struct Room {
    doc: DocId,
    current: watch::Sender<Revision>,
    /// Held while an edit is merged into the current revision.
    merging: tokio::sync::Mutex<()>,
    editors: watch::Sender<Vec<Editor>>,
    /// Awareness messages, with the client each is from.
    awareness: broadcast::Sender<(u64, Bytes)>,
    /// There was an edit, or a client left.
    touched: Notify,
}

impl Room {
    fn new(doc: DocId, state: &[u8]) -> Self {
        Self {
            doc,
            current: watch::Sender::new(Revision::new(0, state)),
            merging: tokio::sync::Mutex::default(),
            editors: watch::Sender::default(),
            awareness: broadcast::Sender::new(16),
            touched: Notify::new(),
        }
    }

    fn enter(self: &Arc<Self>, name: String) -> Result<Seat, Refusal> {
        if self.editors.borrow().len() >= MAX_CLIENTS_PER_DOCUMENT {
            return Err((CLOSE_TRY_AGAIN, "Too many people edit this document"));
        }
        let client = NEXT_CLIENT.fetch_add(1, Ordering::Relaxed);
        self.editors.send_modify(|editors| {
            editors.push(Editor {
                client,
                client_id: format!("collab_{}", uuid::Uuid::now_v7()),
                name,
            });
        });
        Ok(Seat {
            room: self.clone(),
            client,
        })
    }

    fn is_empty(&self) -> bool {
        self.editors.borrow().is_empty()
    }

    /// Merge an edit; the number of the revision it makes, if it changes
    /// anything. The document must not grow beyond `max_bytes`.
    async fn merge(&self, update: Bytes, max_bytes: usize) -> Result<Option<u64>, Refused> {
        let _merging = self.merging.lock().await;
        let Revision { number, message } = self.current.borrow().clone();
        let name = self.doc.text_name();
        // Off the workers, as a state can be made to take a while.
        let merged = spawn_blocking(move || {
            let state = &message[2..];
            let Some(merged) = Document::read(name, state)?.merge(&update)? else {
                return Ok(None);
            };
            let merged = merged.state();
            if merged.len() > max_bytes.max(state.len()) {
                return Err(Refused::TooLarge);
            }
            Ok(Some(Revision::new(number + 1, &merged)))
        });
        let merged = merged.await.unwrap_or(Err(Refused::Malformed))?;
        Ok(merged.map(|revision| {
            let number = revision.number;
            self.current.send_replace(revision);
            self.touched.notify_one();
            number
        }))
    }

    /// Save the document if it was edited since revision `saved`; the revision
    /// that is saved then.
    async fn save(&self, pool: &PgPool, saved: u64) -> Result<u64, CollabError> {
        let current = self.current.borrow().clone();
        if current.number == saved {
            return Ok(saved);
        }
        let stored = collab::save(pool, &self.doc, current.state().into()).await?;
        if stored != current.state() {
            // Everybody here gets what another server saved.
            let stored = Bytes::from(stored);
            match self.merge(stored.clone(), usize::MAX).await {
                Err(Refused::Unrelated) => self.start_over(&stored).await,
                merged => drop(merged?),
            }
        }
        Ok(current.number)
    }

    /// Go on with another document, that another server put in place of this one.
    async fn start_over(&self, state: &[u8]) {
        warn!(doc_id = %self.doc, "a collab document was started over elsewhere; edits since it was last saved are lost");
        let _merging = self.merging.lock().await;
        self.current
            .send_modify(|current| *current = Revision::new(current.number + 1, state));
        self.touched.notify_one();
    }

    /// The message that tells `client` who else is there.
    fn presence(&self, client: u64) -> Message {
        let editors = self.editors.borrow();
        let others = editors.iter().filter(|editor| editor.client != client);
        let others: Vec<_> = others
            .map(|editor| {
                serde_json::json!({
                    "clientId": editor.client_id,
                    "name": editor.name,
                    "color": COLORS[(editor.client % COLORS.len() as u64) as usize],
                })
            })
            .collect();
        let presence = serde_json::json!({ "type": "awareness", "users": others });
        Message::Binary(message(&[AWARENESS], presence.to_string().as_bytes()))
    }
}

/// A client's place in a room, given back when dropped.
struct Seat {
    room: Arc<Room>,
    client: u64,
}

impl Drop for Seat {
    fn drop(&mut self) {
        self.room
            .editors
            .send_modify(|editors| editors.retain(|editor| editor.client != self.client));
        self.room.touched.notify_one();
    }
}

/// The documents that are open on this server.
#[derive(Default)]
pub struct Rooms(Mutex<HashMap<DocId, Arc<Room>>>);

impl Rooms {
    fn lock(&self) -> MutexGuard<'_, HashMap<DocId, Arc<Room>>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Let go of a room if nobody is in it and revision `saved` is its last.
    fn close(&self, room: &Room, saved: u64) -> bool {
        // Nobody enters a room without this lock.
        let mut rooms = self.lock();
        let done = room.is_empty() && room.current.borrow().number == saved;
        if done {
            rooms.remove(&room.doc);
        }
        done
    }
}

/// Close code and reason for a client that cannot join.
type Refusal = (u16, &'static str);

/// Take a place in the room of `doc`, opening the document if nobody has.
async fn join(state: &AppState, pool: &PgPool, doc: DocId, name: String) -> Result<Seat, Refusal> {
    if let Some(room) = state.collab_rooms().lock().get(&doc) {
        return room.enter(name);
    }
    let opened = collab::open(pool, &doc).await.map_err(|e| match e {
        CollabError::NotFound => (CLOSE_NOT_FOUND, "No such document"),
        CollabError::Database(e) => {
            error!(doc_id = %doc, error = %e, "could not load a collab document");
            (CLOSE_TRY_AGAIN, "The document is not available right now")
        }
        CollabError::Stored(e) => {
            // Its text is still there; deleting the row starts over from that.
            error!(doc_id = %doc, error = %e, "the row in soul.collab_docs cannot be edited");
            (CLOSE_UNUSABLE, "The stored document cannot be used")
        }
    })?;
    let mut rooms = state.collab_rooms().lock();
    // Somebody else may have been faster.
    if let Some(room) = rooms.get(&doc) {
        return room.enter(name);
    }
    if rooms.len() >= MAX_DOCUMENTS {
        warn!(open = rooms.len(), "too many collab documents are open");
        return Err((CLOSE_TRY_AGAIN, "Too many documents are open"));
    }
    let room = Arc::new(Room::new(doc.clone(), &opened));
    let seat = room.enter(name)?;
    rooms.insert(doc, room.clone());
    tokio::spawn(keep(state.clone(), pool.clone(), room));
    Ok(seat)
}

/// Save a document while it is edited, and let go of it when everybody has
/// left and it is saved.
async fn keep(state: AppState, pool: PgPool, room: Arc<Room>) {
    let mut saved = 0;
    loop {
        room.touched.notified().await;
        let empty = async {
            while !room.is_empty() {
                room.touched.notified().await;
            }
        };
        let _ = timeout(SAVE_DELAY, empty).await;
        match room.save(&pool, saved).await {
            Ok(revision) => saved = revision,
            Err(e) => {
                error!(doc_id = %room.doc, error = %e, "could not save a collab document; trying again");
                sleep(SAVE_RETRY).await;
                room.touched.notify_one();
                continue;
            }
        }
        if state.collab_rooms().close(&room, saved) {
            return;
        }
    }
}

pub fn router() -> Router<AppState> {
    Router::new().route("/ws/collab/{docId}", get(ws_collab_upgrade))
}

async fn ws_collab_upgrade(
    State(state): State<AppState>,
    Path(doc_id): Path<String>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let principal = match ws_auth::authenticate(&state, &headers).await {
        Ok(p) => p,
        Err(reason) => {
            return ws_auth::refuse(ws, &headers, ws_auth::CLOSE_UNAUTHENTICATED, reason);
        }
    };
    let Some(doc) = DocId::parse(&doc_id) else {
        return ws_auth::refuse(ws, &headers, CLOSE_INVALID_ID, "Invalid docId format");
    };
    // The permission their REST update routes require: personalities and skills
    // are both managed under `/api/v1/soul`.
    if !principal.auth.can("soul", "write") {
        return ws_auth::refuse(
            ws,
            &headers,
            ws_auth::CLOSE_FORBIDDEN,
            "Insufficient permissions",
        );
    }
    let Some(slot) = ws_conn::admit(&principal.auth.user_id) else {
        return ws_auth::refuse(ws, &headers, CLOSE_TRY_AGAIN, "Too many connections");
    };
    let Some(pool) = state.db() else {
        return ws_auth::refuse(ws, &headers, CLOSE_TRY_AGAIN, "Database not available");
    };
    let name = match collab::display_name(pool, &principal.auth.user_id).await {
        Ok(Some(name)) => name,
        _ if principal.auth.role == "admin" => "Admin".into(),
        _ => "User".into(),
    };
    // Before the handshake: a client that is connected waits only a moment for
    // the document before it takes its own copy for the current one.
    let seat = match join(&state, pool, doc, name).await {
        Ok(seat) => seat,
        Err((code, reason)) => return ws_auth::refuse(ws, &headers, code, reason),
    };

    let ended = access_lost(state, principal.auth);
    ws.protocols([principal.protocol])
        .max_message_size(MAX_MESSAGE_BYTES)
        .max_frame_size(MAX_MESSAGE_BYTES)
        .max_write_buffer_size(MAX_QUEUED_BYTES)
        .on_upgrade(move |socket| serve(Connection::new(socket, slot, ended), seat))
        .into_response()
}

fn message(kind: &[u8], payload: &[u8]) -> Bytes {
    [kind, payload].concat().into()
}

async fn serve(mut conn: Connection<WebSocket>, seat: Seat) {
    let Seat { room, client } = &seat;
    let client = *client;
    debug!(client, doc_id = %room.doc, "Collab client connected");
    let mut current = room.current.subscribe();
    let mut editors = room.editors.subscribe();
    let mut awareness = room.awareness.subscribe();

    let revision = current.borrow_and_update().clone();
    // The client knows every revision up to this one.
    let mut seen = revision.number;
    let (name, state) = (room.doc.text_name(), revision.state());
    let whole = state.clone();
    let known = spawn_blocking(move || {
        Document::read(name, &whole).map(|document| document.state_vector())
    });
    let Ok(Ok(known)) = known.await else {
        return;
    };
    for (step, payload) in [(STEP1, &known[..]), (STEP2, &state[..])] {
        if !conn
            .send(Message::Binary(message(&[SYNC, step], payload)))
            .await
        {
            return;
        }
    }
    editors.mark_changed();

    loop {
        // The senders live as long as the room, so nothing below but the
        // connection ends.
        let open = tokio::select! {
            received = conn.recv() => match received {
                Some(Message::Binary(data)) => {
                    receive(&mut conn, room, client, &mut seen, data).await
                }
                Some(_) => true,
                None => false,
            },
            _ = current.changed() => {
                let revision = current.borrow_and_update().clone();
                if revision.number > seen {
                    seen = revision.number;
                    conn.send(Message::Binary(revision.message)).await
                } else {
                    true
                }
            }
            _ = editors.changed() => conn.send(room.presence(client)).await,
            // Whoever is too slow misses some: they are outdated in a moment.
            passed_on = awareness.recv() => match passed_on {
                Ok((from, message)) if from != client => {
                    conn.send(Message::Binary(message)).await
                }
                _ => true,
            },
        };
        if !open {
            break;
        }
    }
    debug!(client, doc_id = %room.doc, "Collab client disconnected");
}

/// Handle a message; whether the connection goes on.
async fn receive(
    conn: &mut Connection<WebSocket>,
    room: &Room,
    client: u64,
    seen: &mut u64,
    data: Bytes,
) -> bool {
    match *data {
        [SYNC, STEP1, ref state_vector @ ..] => {
            let Some(known) = read_known(state_vector) else {
                return true;
            };
            let name = room.doc.text_name();
            let state = room.current.borrow().state();
            let missing = spawn_blocking(move || {
                let document = Document::read(name, &state).ok()?;
                Some(document.missing_from(&known))
            });
            match missing.await {
                Ok(Some(missing)) => {
                    let answer = message(&[SYNC, STEP2], &missing);
                    conn.send(Message::Binary(answer)).await
                }
                _ => true,
            }
        }
        [SYNC, STEP2 | UPDATE, ..] => {
            match room.merge(data.slice(2..), MAX_STATE_BYTES).await {
                Ok(Some(revision)) => {
                    // Not told about its own edit, unless somebody else's came
                    // in between.
                    if revision == *seen + 1 {
                        *seen = revision;
                    }
                    true
                }
                Ok(None) => true,
                Err(Refused::Malformed) => {
                    warn!(client, doc_id = %room.doc, "ignoring a malformed collab update");
                    true
                }
                Err(Refused::Unrelated) => {
                    debug!(client, doc_id = %room.doc, "a collab client edits another document");
                    let revision = room.current.borrow().clone();
                    *seen = revision.number;
                    let whole = message(&[SYNC, STEP2], &revision.state());
                    conn.send(Message::Binary(whole)).await
                }
                Err(Refused::TooLarge) => {
                    warn!(client, doc_id = %room.doc, "a collab document would become too large");
                    let close = CloseFrame {
                        code: CLOSE_TOO_LARGE,
                        reason: "The document is too large".into(),
                    };
                    conn.send(Message::Close(Some(close))).await;
                    false
                }
            }
        }
        [AWARENESS, ..] => {
            if data.len() <= MAX_AWARENESS_BYTES {
                let _ = room.awareness.send((client, data));
            }
            true
        }
        _ => true,
    }
}
