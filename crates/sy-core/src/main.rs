//! SecureYeoman Core Server — axum-based REST/WS API.

use std::net::SocketAddr;

use sy_core::db;
use sy_core::server;
use sy_core::state;
use tracing::info;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    // Initialize tracing
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "sy_core=info,tower_http=info".into()),
        )
        .with_target(false)
        .init();

    // Load defaults → TOML file (if present) → env var overrides
    let config = sy_core::types::CoreConfig::load(None)?;
    config.check_supported()?;
    let addr: SocketAddr = format!("{}:{}", config.host, config.port).parse()?;

    // Refuse to boot an *exposed* server (non-loopback bind or remote access
    // enabled) without a strong JWT secret — a missing/weak/placeholder secret
    // would let anyone forge admin tokens. Loopback-only dev runs are allowed to
    // fall back to a random ephemeral secret (see AppState::new).
    let remote_access_enabled =
        std::env::var("SECUREYEOMAN_ALLOW_REMOTE_ACCESS").is_ok_and(|v| v == "true" || v == "1");
    let exposed = !addr.ip().is_loopback() || remote_access_enabled;
    if exposed {
        let strong = std::env::var("SECUREYEOMAN_JWT_SECRET")
            .ok()
            .is_some_and(|s| sy_core::state::is_strong_jwt_secret(&s));
        if !strong {
            return Err(format!(
                "refusing to start: SECUREYEOMAN_JWT_SECRET must be set to a strong value \
                 (at least 32 bytes and not the dev placeholder) when binding to {addr} or with \
                 SECUREYEOMAN_ALLOW_REMOTE_ACCESS enabled — otherwise admin tokens are forgeable"
            )
            .into());
        }
    }

    let db_url = config.database_url.clone();
    let db_configured = config.database_configured();
    let mut app_state = state::AppState::new(config);

    // Connect to database — retry a few times for embedded PG startup
    let connect = || async {
        match db_url.as_deref() {
            Some(url) => db::pool::create_pool_from_url(url).await,
            None => db::pool::create_pool().await,
        }
    };
    let pool_result = {
        let mut result = connect().await;
        for attempt in 1..=5 {
            // Without a configured database there is nothing to wait for.
            if result.is_ok() || !db_configured {
                break;
            }
            info!("Database not ready, retrying ({attempt}/5)...");
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
            result = connect().await;
        }
        result
    };
    match pool_result {
        Ok(pool) => {
            info!("Connected to PostgreSQL");

            if let Err(e) = db::migrate::run(&pool, db::migrate::MIGRATIONS).await {
                tracing::error!(error = %e, "could not apply the database migrations");
            }

            // Seed default data if DB is empty (first boot)
            let personality_count: (i64,) =
                sqlx::query_as("SELECT count(*) FROM soul.personalities")
                    .fetch_one(&pool)
                    .await
                    .unwrap_or((0,));
            if personality_count.0 == 0 {
                info!("First boot — seeding default personalities and agents");
                crate::db::seed::seed_defaults(&pool).await;
            }

            if let Err(e) = db::models::prune_usage(&pool).await {
                tracing::warn!(error = %e, "old usage records not removed");
            }

            // Load persisted secrets from DB and set as env vars
            let secrets: Vec<(String, String)> =
                sqlx::query_as("SELECT key, value FROM security.policy WHERE key LIKE 'secret:%'")
                    .fetch_all(&pool)
                    .await
                    .unwrap_or_default();

            for (key, value) in &secrets {
                let Some(name) = key.strip_prefix("secret:") else {
                    continue;
                };
                if value.is_empty() {
                    continue;
                }
                // A row written before names were validated could hold `=` or
                // a NUL, which make set_var panic: the server would crash-loop
                // at every boot. Reserved names never apply either.
                if let Some(reason) = sy_core::routes::admin_settings::secret_name_error(name) {
                    tracing::warn!(secret = name, reason, "skipping persisted secret");
                    continue;
                }
                if value.contains('\0') {
                    tracing::warn!(
                        secret = name,
                        "skipping persisted secret with a NUL in its value"
                    );
                    continue;
                }
                // SAFETY: a validated name and value; startup, before the
                // listener accepts requests.
                unsafe { std::env::set_var(name, value) };
                info!(secret = name, "loaded persisted secret");
            }
            if !secrets.is_empty() {
                info!(count = secrets.len(), "persisted secrets loaded");
            }

            app_state = app_state.with_db(pool);

            if let Some(pool) = app_state.db().cloned() {
                // What the TS gateway added to the library at every start.
                if let Err(e) = sy_core::db::sra::seed_builtins(&pool).await {
                    tracing::warn!(error = %e, "could not add the built-in security blueprints");
                }
                if let Err(e) = sy_core::db::iac::seed_builtins(&pool).await {
                    tracing::warn!(error = %e, "could not add the built-in IaC templates");
                }
                tokio::spawn(sy_core::routes::dlp::purge_daily(pool.clone()));
                tokio::spawn(sy_core::routes::brain::expire_hourly(pool.clone()));
                tokio::spawn(sy_core::orchestration::running::watch(pool));
            }

            // Verify the audit chain once at boot, off the startup path:
            // health and analytics report this result until the next
            // verification is requested.
            if let (Some(pool), Some(trail)) = (app_state.db().cloned(), app_state.audit().cloned())
            {
                tokio::spawn(async move {
                    match trail.verify(&pool).await {
                        Ok(v) if v.valid => {
                            info!(entries = v.entries_checked, "audit chain verified");
                        }
                        Ok(_) => {} // verify() logs the break
                        Err(e) => {
                            tracing::warn!(error = %e, "could not verify the audit chain at boot");
                        }
                    }
                });
            }
        }
        // Serving without the configured database would last until someone
        // noticed: exit, so that the supervisor starts over once it is back.
        Err(e) if db_configured => {
            tracing::error!("giving up on the configured database: {e}");
            return Err(e.into());
        }
        Err(e) => {
            tracing::warn!("No database configured ({e}) — routes that need one will return 503");
        }
    }

    let app = server::build_router(app_state);

    info!("sy-core listening on {addr}");
    let listener = tokio::net::TcpListener::bind(addr).await?;
    // Serve with ConnectInfo so the real TCP peer address is available to the
    // client-IP helper. Without this, IP-based controls (local-network gate,
    // rate limit, IP reputation) would have no authoritative source and fall
    // back to the spoofable `X-Forwarded-For` header.
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await?;

    Ok(())
}
