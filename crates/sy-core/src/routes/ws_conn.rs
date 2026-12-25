//! What every `/ws/*` connection is held to.
//!
//! - It counts against a limit, overall and per principal ([`admit`]).
//! - Its client must keep reading: a message that cannot be written within
//!   10 seconds ends it, so that what is queued for it is freed.
//! - Its client must show signs of life: a peer that vanished without closing
//!   (a sleeping laptop, a dropped network) is pinged and given up after a
//!   minute. Browsers answer pings on their own.
//! - Its user must keep the access it was opened with
//!   (`auth::principal::access_lost`).

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use axum::Error;
use axum::body::Bytes;
use axum::extract::ws::Message;
use futures::future::{BoxFuture, Fuse};
use futures::{FutureExt, Sink, SinkExt, Stream, StreamExt};
use tokio::time::{Instant, Interval, MissedTickBehavior, interval_at, timeout};

/// Connections served at once. A dashboard tab holds up to four, and on most
/// installs everybody is the same `admin` principal.
const MAX_CONNECTIONS: usize = 512;
const MAX_PER_PRINCIPAL: usize = 128;

const SEND_TIMEOUT: Duration = Duration::from_secs(10);
const PING_EVERY: Duration = Duration::from_secs(30);
const IDLE_LIMIT: Duration = Duration::from_secs(60);

/// Close code "try again later", for a connection past the limit.
pub const CLOSE_TRY_AGAIN: u16 = 1013;

/// Open connections per principal.
static OPEN: LazyLock<Mutex<HashMap<String, usize>>> = LazyLock::new(Mutex::default);

fn open_connections() -> MutexGuard<'static, HashMap<String, usize>> {
    OPEN.lock().unwrap_or_else(PoisonError::into_inner)
}

/// A place among the open connections, given back when dropped.
pub struct Slot(String);

/// Take a place for `user_id`; `None` when the limit is reached.
pub fn admit(user_id: &str) -> Option<Slot> {
    let mut open = open_connections();
    let own = open.get(user_id).copied().unwrap_or(0);
    if own >= MAX_PER_PRINCIPAL || open.values().sum::<usize>() >= MAX_CONNECTIONS {
        tracing::warn!(user_id, own, "WebSocket connection limit reached");
        return None;
    }
    open.insert(user_id.to_string(), own + 1);
    Some(Slot(user_id.to_string()))
}

impl Drop for Slot {
    fn drop(&mut self) {
        let mut open = open_connections();
        if let Some(n) = open.get_mut(&self.0) {
            *n -= 1;
            if *n == 0 {
                open.remove(&self.0);
            }
        }
    }
}

/// An accepted WebSocket. Generic over the socket only for its tests.
pub struct Connection<S> {
    socket: S,
    ping: Interval,
    last_heard: Instant,
    ended: Fuse<BoxFuture<'static, ()>>,
    _slot: Slot,
}

impl<S> Connection<S>
where
    S: Stream<Item = Result<Message, Error>> + Sink<Message, Error = Error> + Unpin,
{
    /// The connection is over once `ended` completes.
    pub fn new(socket: S, slot: Slot, ended: impl Future<Output = ()> + Send + 'static) -> Self {
        let now = Instant::now();
        let mut ping = interval_at(now + PING_EVERY, PING_EVERY);
        ping.set_missed_tick_behavior(MissedTickBehavior::Delay);
        Self {
            socket,
            ping,
            last_heard: now,
            ended: ended.boxed().fuse(),
            _slot: slot,
        }
    }

    /// The client's next message; `None` once the connection is over, because
    /// the client closed it, broke the protocol or is gone, or because its user
    /// lost the access. Must be polled for as long as the connection is open, as
    /// it is also what sends the pings. Safe to drop and call again, as
    /// `select!` does.
    pub async fn recv(&mut self) -> Option<Message> {
        loop {
            tokio::select! {
                msg = self.socket.next() => {
                    let msg = match msg {
                        Some(Ok(msg)) => msg,
                        Some(Err(_)) | None => return None,
                    };
                    self.last_heard = Instant::now();
                    match msg {
                        Message::Close(_) => return None,
                        Message::Ping(_) | Message::Pong(_) => {}
                        msg => return Some(msg),
                    }
                }
                () = &mut self.ended => return None,
                _ = self.ping.tick() => {
                    if self.last_heard.elapsed() >= IDLE_LIMIT
                        || !self.send(Message::Ping(Bytes::new())).await
                    {
                        return None;
                    }
                }
            }
        }
    }

    /// Send a message. After `false` the connection is unusable: a write that
    /// timed out may have stopped in the middle of a frame.
    pub async fn send(&mut self, msg: Message) -> bool {
        matches!(
            timeout(SEND_TIMEOUT, self.socket.send(msg)).await,
            Ok(Ok(()))
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::future::pending;
    use std::pin::Pin;
    use std::task::{Context, Poll};

    /// A peer that sends nothing by itself.
    #[derive(Default)]
    struct FakeSocket {
        /// Never lets a write finish.
        stuck: bool,
        /// Answers a ping with a pong.
        alive: bool,
        pongs: usize,
    }

    impl Stream for FakeSocket {
        type Item = Result<Message, Error>;
        fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
            if self.pongs == 0 {
                return Poll::Pending;
            }
            self.pongs -= 1;
            cx.waker().wake_by_ref();
            Poll::Ready(Some(Ok(Message::Pong(Bytes::new()))))
        }
    }

    impl Sink<Message> for FakeSocket {
        type Error = Error;
        fn poll_ready(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), Error>> {
            Poll::Ready(Ok(()))
        }
        fn start_send(mut self: Pin<&mut Self>, msg: Message) -> Result<(), Error> {
            if self.alive && matches!(msg, Message::Ping(_)) {
                self.pongs += 1;
            }
            Ok(())
        }
        fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), Error>> {
            if self.stuck {
                Poll::Pending
            } else {
                Poll::Ready(Ok(()))
            }
        }
        fn poll_close(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), Error>> {
            Poll::Ready(Ok(()))
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_client_that_stops_reading_is_given_up() {
        let socket = FakeSocket {
            stuck: true,
            ..Default::default()
        };
        let mut conn = Connection::new(socket, admit("stuck").unwrap(), pending());
        let started = Instant::now();
        assert!(!conn.send(Message::Text("x".into())).await);
        assert_eq!(started.elapsed().as_secs(), SEND_TIMEOUT.as_secs());
    }

    #[tokio::test(start_paused = true)]
    async fn a_silent_peer_is_given_up_and_a_live_one_is_not() {
        let mut gone = Connection::new(FakeSocket::default(), admit("gone").unwrap(), pending());
        let started = Instant::now();
        assert!(gone.recv().await.is_none());
        assert!(started.elapsed() <= IDLE_LIMIT + PING_EVERY);

        let socket = FakeSocket {
            alive: true,
            ..Default::default()
        };
        let mut idle = Connection::new(socket, admit("idle").unwrap(), pending());
        let an_hour = timeout(Duration::from_secs(3600), idle.recv()).await;
        assert!(an_hour.is_err(), "a client that answers pings was dropped");
    }

    #[test]
    fn places_are_limited_per_principal_and_given_back() {
        let mut slots: Vec<Slot> = (0..MAX_PER_PRINCIPAL)
            .map(|_| admit("greedy").unwrap())
            .collect();
        assert!(admit("greedy").is_none());
        assert!(admit("modest").is_some());
        slots.pop();
        assert!(admit("greedy").is_some());
        drop(slots);
        assert!(!open_connections().contains_key("greedy"));
    }
}
