//! Who still works on a run: leases on agent delegations and on swarm,
//! council, team and workflow runs, and the end of those nobody holds any
//! more. See [`crate::orchestration::running`].

use sqlx::PgPool;

/// How long a lease lasts without being renewed. All times are the database's:
/// the servers' clocks may differ.
pub const LEASE_SECS: i32 = 90;

/// What the row of an abandoned run says went wrong.
pub const INTERRUPTED: &str = "The server stopped while this was running";

pub async fn take_lease(pool: &PgPool, run_id: &str) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO agents.run_leases (run_id, expires_at)
         VALUES ($1, NOW() + make_interval(secs => $2))
         ON CONFLICT (run_id) DO UPDATE SET expires_at = EXCLUDED.expires_at",
    )
    .bind(run_id)
    .bind(f64::from(LEASE_SECS))
    .execute(pool)
    .await?;
    Ok(())
}

/// `false` when the lease is gone or has run out: the run may be on record as
/// abandoned already.
pub async fn renew_lease(pool: &PgPool, run_id: &str) -> Result<bool, sqlx::Error> {
    let renewed = sqlx::query(
        "UPDATE agents.run_leases SET expires_at = NOW() + make_interval(secs => $2)
         WHERE run_id = $1 AND expires_at > NOW()",
    )
    .bind(run_id)
    .bind(f64::from(LEASE_SECS))
    .execute(pool)
    .await?;
    Ok(renewed.rows_affected() > 0)
}

pub async fn drop_lease(pool: &PgPool, run_id: &str) -> Result<(), sqlx::Error> {
    sqlx::query("DELETE FROM agents.run_leases WHERE run_id = $1")
        .bind(run_id)
        .execute(pool)
        .await?;
    Ok(())
}

/// Fail the runs nobody executes any more and return how many there were.
///
/// Those are the ones whose lease ran out. One without a lease was started by
/// a server that takes none, or never got as far as taking it: it gets ten
/// minutes, the longest an agent may take.
pub async fn fail_abandoned(pool: &PgPool) -> Result<u64, sqlx::Error> {
    let mut failed = sqlx::query(
        "UPDATE agents.delegations r SET status = 'failed', error = $1, completed_at = NOW()
         WHERE r.status IN ('pending', 'running')
           AND COALESCE((SELECT l.expires_at FROM agents.run_leases l WHERE l.run_id = r.id),
                        COALESCE(r.started_at, r.created_at) + INTERVAL '10 minutes') < NOW()",
    )
    .bind(INTERRUPTED)
    .execute(pool)
    .await?
    .rows_affected();
    let swarms: Vec<String> = sqlx::query_scalar(
        "UPDATE agents.swarm_runs r SET status = 'failed', error = $1,
                completed_at = (EXTRACT(epoch FROM now()) * 1000)::bigint
         WHERE r.status IN ('pending', 'running')
           AND COALESCE((SELECT l.expires_at FROM agents.run_leases l WHERE l.run_id = r.id),
                        to_timestamp(COALESCE(r.started_at, r.created_at) / 1000.0)
                            + INTERVAL '10 minutes') < NOW()
         RETURNING r.id",
    )
    .bind(INTERRUPTED)
    .fetch_all(pool)
    .await?;
    for run_id in &swarms {
        end_open_calls(pool, run_id, Some(INTERRUPTED)).await?;
        failed += 1;
    }
    // A council run has no error column; the TS gateway put it there too.
    failed += sqlx::query(
        "UPDATE agents.council_runs r SET status = 'failed', decision = 'Error: ' || $1,
                completed_at = (EXTRACT(epoch FROM now()) * 1000)::bigint
         WHERE r.status IN ('pending', 'running')
           AND COALESCE((SELECT l.expires_at FROM agents.run_leases l WHERE l.run_id = r.id),
                        to_timestamp(COALESCE(r.started_at, r.created_at) / 1000.0)
                            + INTERVAL '10 minutes') < NOW()",
    )
    .bind(INTERRUPTED)
    .execute(pool)
    .await?
    .rows_affected();
    failed += sqlx::query(
        "UPDATE agents.team_runs r SET status = 'failed', error = $1,
                completed_at = (EXTRACT(epoch FROM now()) * 1000)::bigint
         WHERE r.status IN ('pending', 'running')
           AND COALESCE((SELECT l.expires_at FROM agents.run_leases l WHERE l.run_id = r.id),
                        to_timestamp(COALESCE(r.started_at, r.created_at) / 1000.0)
                            + INTERVAL '10 minutes') < NOW()",
    )
    .bind(INTERRUPTED)
    .execute(pool)
    .await?
    .rows_affected();
    failed += sqlx::query(
        "UPDATE workflow.runs r SET status = 'failed', error = $1,
                completed_at = (EXTRACT(epoch FROM now()) * 1000)::bigint
         WHERE r.status IN ('pending', 'running')
           AND COALESCE((SELECT l.expires_at FROM agents.run_leases l WHERE l.run_id = r.id::text),
                        to_timestamp(COALESCE(r.started_at, r.created_at) / 1000.0)
                            + INTERVAL '10 minutes') < NOW()",
    )
    .bind(INTERRUPTED)
    .execute(pool)
    .await?
    .rows_affected();
    // Those of runs that are over: a server drops its leases itself, except
    // when it stops, and for the agent calls that end with the run that made
    // them. Later than they run out, so that none is gone before its run is
    // failed.
    sqlx::query("DELETE FROM agents.run_leases WHERE expires_at < NOW() - INTERVAL '10 minutes'")
        .execute(pool)
        .await?;
    Ok(failed)
}

/// End what a run that is over was still waiting for: its swarm members and
/// its agent calls. They failed with `error`, or were cancelled without one.
pub async fn end_open_calls(
    pool: &PgPool,
    run_id: &str,
    error: Option<&str>,
) -> Result<(), sqlx::Error> {
    let status = if error.is_some() {
        "failed"
    } else {
        "cancelled"
    };
    sqlx::query(
        "UPDATE agents.swarm_members SET status = $2, result = 'Error: ' || $3,
                completed_at = (EXTRACT(epoch FROM now()) * 1000)::bigint
         WHERE swarm_run_id = $1 AND status IN ('pending', 'running')",
    )
    .bind(run_id)
    .bind(status)
    .bind(error)
    .execute(pool)
    .await?;
    sqlx::query(
        "UPDATE agents.delegations SET status = $2, error = $3, completed_at = NOW()
         WHERE correlation_id = $1 AND status IN ('pending', 'running')",
    )
    .bind(run_id)
    .bind(status)
    .bind(error)
    .execute(pool)
    .await?;
    Ok(())
}
