//! PostgreSQL connection pool initialization.

use std::time::Duration;

use sqlx::Executor;
use sqlx::PgPool;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};

use crate::types::config::env_value;

/// Connections per pool. Every authenticated request may also do a
/// token-revocation lookup, so this must not be a test-sized pool.
const MAX_CONNECTIONS: u32 = 20;

/// Shared pool options: bounded connection lifecycle + a server-side statement
/// timeout. Without these, a stuck query holds a connection (and a worker)
/// indefinitely and `acquire()` can block forever under contention.
fn pool_options(max_connections: u32) -> PgPoolOptions {
    PgPoolOptions::new()
        .max_connections(max_connections)
        // Fail fast instead of blocking forever when the pool is exhausted.
        .acquire_timeout(Duration::from_secs(10))
        // Recycle idle / long-lived connections.
        .idle_timeout(Duration::from_secs(600))
        .max_lifetime(Duration::from_secs(1800))
        .after_connect(|conn, _meta| {
            Box::pin(async move {
                // Cap any single statement server-side so a runaway query can't
                // pin a connection (and the request handler) indefinitely.
                conn.execute("SET statement_timeout = '30s'").await?;
                Ok(())
            })
        })
}

/// Create a PostgreSQL connection pool.
///
/// Reads `DATABASE_URL` first. If not set or empty, connects with the individual env
/// vars: `DATABASE_HOST`, `DATABASE_PORT`, `DATABASE_USER`, `DATABASE_NAME`,
/// `POSTGRES_PASSWORD`.
pub async fn create_pool() -> Result<PgPool, String> {
    if let Some(url) = env_value("DATABASE_URL") {
        return create_pool_from_url(&url).await;
    }
    let options = options_from_vars(env_value)?;
    connect(options).await
}

/// The values go to the driver as they are. Composing a URL from them broke on
/// a password holding `/`, `#`, `?`, `@` or `%`, as generated ones often do.
fn options_from_vars(var: impl Fn(&str) -> Option<String>) -> Result<PgConnectOptions, String> {
    let get = |name: &str, default: &str| var(name).unwrap_or_else(|| default.to_string());
    let password =
        var("POSTGRES_PASSWORD").ok_or("Neither DATABASE_URL nor POSTGRES_PASSWORD is set")?;
    let port = get("DATABASE_PORT", "5432");
    let port: u16 = port
        .trim()
        .parse()
        .map_err(|_| format!("DATABASE_PORT is not a port number: {port:?}"))?;
    Ok(PgConnectOptions::new()
        .host(&get("DATABASE_HOST", "127.0.0.1"))
        .port(port)
        .username(&get("DATABASE_USER", "secureyeoman"))
        .database(&get("DATABASE_NAME", "secureyeoman"))
        .password(&password))
}

/// Create a pool from an explicit URL — `database_url` from the config file or
/// `DATABASE_URL`, which production deployments set.
pub async fn create_pool_from_url(url: &str) -> Result<PgPool, String> {
    let options = url
        .parse::<PgConnectOptions>()
        .map_err(|e| format!("Invalid database URL: {e}"))?;
    connect(options).await
}

async fn connect(options: PgConnectOptions) -> Result<PgPool, String> {
    pool_options(MAX_CONNECTIONS)
        .connect_with(options)
        .await
        .map_err(|e| format!("Failed to connect to PostgreSQL: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn options(vars: &[(&str, &str)]) -> Result<PgConnectOptions, String> {
        options_from_vars(|name| {
            vars.iter()
                .find(|(n, _)| *n == name)
                .map(|(_, v)| v.to_string())
        })
    }

    #[test]
    fn separate_variables_need_no_url_escaping() {
        let options = options(&[
            ("POSTGRES_PASSWORD", "Ab/c#d?e%41@f:g"),
            ("DATABASE_HOST", "db.internal"),
            ("DATABASE_PORT", "25060"),
            ("DATABASE_USER", "sy@tenant"),
            ("DATABASE_NAME", "sy/main"),
        ])
        .unwrap();
        assert_eq!(options.get_host(), "db.internal");
        assert_eq!(options.get_port(), 25060);
        assert_eq!(options.get_username(), "sy@tenant");
        assert_eq!(options.get_database(), Some("sy/main"));
    }

    #[test]
    fn unusable_settings_are_named() {
        assert!(options(&[]).unwrap_err().contains("POSTGRES_PASSWORD"));
        let error = options(&[("POSTGRES_PASSWORD", "x"), ("DATABASE_PORT", "http")]);
        assert!(error.unwrap_err().contains("DATABASE_PORT"));
    }
}
