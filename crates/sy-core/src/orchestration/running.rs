//! Runs in progress: agent delegations, and swarm, council, team and workflow
//! runs.
//!
//! Whoever executes a run holds a lease on it (`agents.run_leases`) and keeps
//! renewing it. Several servers can share a database, so a row that says
//! "running" does not tell whether anybody still works on it; an expired lease
//! does. A run whose server is gone is failed by [`watch`], and a server that
//! lost the lease of a run, because it was cancelled on another one or given up
//! on, stops executing it.

use std::future::Future;
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use dashmap::DashMap;
use sqlx::PgPool;
use tokio::sync::Notify;

use crate::db::runs;

/// How often a lease is renewed. It lasts for a few renewals
/// ([`runs::LEASE_SECS`]), so that a slow database does not end a run.
const RENEW_EVERY: Duration = Duration::from_secs(20);
const _: () = assert!(RENEW_EVERY.as_secs() * 3 <= runs::LEASE_SECS as u64);

/// How often each server looks for runs nobody executes any more.
const CHECK_EVERY: Duration = Duration::from_secs(30);

/// The runs this server executes, to stop one without waiting for a renewal.
static RUNNING: LazyLock<DashMap<String, Arc<Notify>>> = LazyLock::new(DashMap::new);

/// An entry of [`RUNNING`], which goes with it, also when the work is dropped
/// halfway.
struct Entry {
    id: String,
    stop: Arc<Notify>,
}

impl Entry {
    fn new(id: &str) -> Self {
        let stop = Arc::new(Notify::new());
        RUNNING.insert(id.to_string(), stop.clone());
        Self {
            id: id.to_string(),
            stop,
        }
    }

    async fn supervise<T>(self, pool: &PgPool, work: impl Future<Output = T>) -> Option<T> {
        let done = tokio::select! {
            done = work => Some(done),
            () = self.stop.notified() => None,
            // Cancelled on another server, or nobody could tell that this one
            // still works on it.
            () = hold_lease(pool, &self.id) => {
                fail_abandoned(pool).await;
                return None;
            }
        };
        if let Err(e) = runs::drop_lease(pool, &self.id).await {
            tracing::warn!(run_id = self.id, error = %e, "could not drop the lease of a run");
        }
        done
    }
}

impl Drop for Entry {
    fn drop(&mut self) {
        RUNNING.remove(&self.id);
    }
}

/// Execute the run `id`. `None` when it was stopped before `work` was done;
/// `work` is dropped at its next await then, instead of spending tokens on an
/// answer nobody will see.
pub async fn supervise<T>(pool: &PgPool, id: &str, work: impl Future<Output = T>) -> Option<T> {
    Entry::new(id).supervise(pool, work).await
}

/// Execute a run in a task of its own: a client that stops waiting must not
/// end it.
pub fn spawn(pool: PgPool, id: String, work: impl Future<Output = ()> + Send + 'static) {
    // Not in the task: the run can be stopped before that begins.
    let entry = Entry::new(&id);
    tokio::spawn(async move {
        if entry.supervise(&pool, work).await.is_some() {
            return;
        }
        tracing::info!(run_id = %id, "run stopped");
        // The agent calls it was waiting for were dropped with it.
        if let Err(e) = runs::end_open_calls(&pool, &id, None).await {
            tracing::warn!(run_id = %id, error = %e, "could not end the calls of a stopped run");
        }
    });
}

/// Renews the lease of a run; returns when it is lost.
async fn hold_lease(pool: &PgPool, id: &str) {
    let mut held = false;
    loop {
        let renewed = if held {
            runs::renew_lease(pool, id).await
        } else {
            runs::take_lease(pool, id).await.map(|()| true)
        };
        match renewed {
            Ok(true) => held = true,
            Ok(false) => return,
            Err(e) => tracing::warn!(run_id = id, error = %e, "could not renew the lease of a run"),
        }
        tokio::time::sleep(RENEW_EVERY).await;
    }
}

/// Stop executing a run that is on record as over: at once on this server, and
/// at the next renewal on another one.
pub async fn stop(pool: &PgPool, id: &str) {
    if let Some((_, stop)) = RUNNING.remove(id) {
        stop.notify_one();
    } else if let Err(e) = runs::drop_lease(pool, id).await {
        tracing::warn!(run_id = id, error = %e, "could not drop the lease of a run");
    }
}

/// Fail the runs nobody executes any more, now and from time to time: those a
/// stopped server left behind would read "running" for ever.
pub async fn watch(pool: PgPool) {
    loop {
        fail_abandoned(&pool).await;
        tokio::time::sleep(CHECK_EVERY).await;
    }
}

async fn fail_abandoned(pool: &PgPool) {
    match runs::fail_abandoned(pool).await {
        Ok(0) => {}
        Ok(failed) => tracing::warn!(failed, "failed the runs of a server that stopped"),
        Err(e) => tracing::warn!(error = %e, "could not look for abandoned runs"),
    }
}
