//! SecureYeoman Edge Runtime — standalone binary for IoT/edge devices.
//!
//! Replaces the Go edge binary with a smaller, lower-RSS Rust implementation.
//! Reuses sy-crypto and sy-hwprobe workspace crates.

mod a2a;
mod capabilities;
mod certpin;
mod llm;
mod mdns;
mod memory;
mod messaging;
mod metrics;
mod parent;
mod ratelimit;
mod sandbox;
mod scheduler;
mod server;
mod updater;

use clap::{Parser, Subcommand};
use std::net::{IpAddr, SocketAddr};
use tracing::{info, warn};

const VERSION: &str = env!("CARGO_PKG_VERSION");
const DEFAULT_PORT: u16 = 18891;
const DEFAULT_HOST: &str = "0.0.0.0";

/// The value of an environment variable, unless it is empty, as a compose file
/// passes on a setting that nobody made.
fn env_value(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}

/// Port and address to listen on, as far as the environment says.
fn listen_from_env() -> (u16, String) {
    let port = env_value("SECUREYEOMAN_EDGE_PORT").and_then(|s| s.parse().ok());
    let host = env_value("SECUREYEOMAN_EDGE_HOST");
    (
        port.unwrap_or(DEFAULT_PORT),
        host.unwrap_or_else(|| DEFAULT_HOST.to_string()),
    )
}

#[derive(Parser)]
#[command(name = "sy-edge", version = VERSION, about = "SecureYeoman Edge Runtime")]
struct Cli {
    #[command(subcommand)]
    command: Option<Commands>,
}

#[derive(Subcommand)]
enum Commands {
    /// Start the edge runtime
    Start {
        /// HTTP port (default: 18891)
        #[arg(short, long, default_value_t = DEFAULT_PORT)]
        port: u16,

        /// Bind address
        #[arg(short = 'H', long, default_value = DEFAULT_HOST)]
        host: String,

        /// Log level (debug, info, warn, error)
        #[arg(short, long, default_value = "info")]
        log_level: String,

        /// Parent SY instance URL for auto-registration
        #[arg(long)]
        parent: Option<String>,
    },

    /// Register with a parent SecureYeoman instance
    Register {
        /// Parent instance URL
        #[arg(long)]
        parent: String,

        /// API key or login token of the parent (default: SECUREYEOMAN_EDGE_TOKEN)
        #[arg(long)]
        token: Option<String>,
    },

    /// Display node capabilities
    Status,
}

#[tokio::main]
async fn main() {
    make_non_dumpable();
    let cli = Cli::parse();

    match cli.command {
        Some(Commands::Start {
            port,
            host,
            log_level,
            parent,
        }) => {
            init_tracing(&log_level);
            run_start(port, host, parent).await;
        }
        Some(Commands::Register { parent, token }) => {
            init_tracing("info");
            run_register(&parent, token).await;
        }
        Some(Commands::Status) => {
            run_status();
        }
        None => {
            // Default: start with env-based config
            let (port, host) = listen_from_env();
            let log_level =
                env_value("SECUREYEOMAN_EDGE_LOG_LEVEL").unwrap_or_else(|| "info".to_string());

            init_tracing(&log_level);
            run_start(port, host, None).await;
        }
    }
}

/// Mark the process non-dumpable, so a program it runs for /api/v1/exec
/// (same user, not root) cannot read its environment (tokens, API keys)
/// from `/proc/<pid>/environ`, nor its memory; core dumps are off too.
#[cfg(target_os = "linux")]
fn make_non_dumpable() {
    // SAFETY: PR_SET_DUMPABLE takes integer arguments only and changes only
    // this process's dumpable attribute.
    if unsafe { libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0) } != 0 {
        eprintln!(
            "sy-edge: could not mark the process non-dumpable: {}",
            std::io::Error::last_os_error()
        );
    }
}

#[cfg(not(target_os = "linux"))]
fn make_non_dumpable() {}

fn init_tracing(level: &str) {
    use tracing_subscriber::{EnvFilter, fmt};

    let filter = EnvFilter::try_new(level).unwrap_or_else(|_| EnvFilter::new("info"));

    fmt()
        .with_env_filter(filter)
        .json()
        .with_target(false)
        .init();
}

async fn run_start(port: u16, host: String, parent_url: Option<String>) {
    info!(version = VERSION, port, host = %host, "SecureYeoman Edge starting");

    let caps = capabilities::detect();
    info!(
        node_id = %caps.node_id,
        hostname = %caps.hostname,
        arch = %caps.arch,
        memory_mb = caps.total_memory_mb,
        cpu_cores = caps.cpu_cores,
        has_gpu = caps.has_gpu,
        has_tpu = caps.has_tpu,
        "Capabilities detected"
    );

    // Initialize subsystems
    let metrics_collector = metrics::MetricsCollector::new();
    let memory_store = memory::MemoryStore::new();
    let sandbox_mgr = sandbox::SandboxManager::new();
    let llm_client = llm::LlmClient::from_env();
    let messenger = messaging::Messenger::from_env();
    let scheduler = scheduler::Scheduler::new();
    let a2a_manager = a2a::A2AManager::new();
    let rate_limiter = ratelimit::RateLimiter::new(100.0, 200);

    // Resolve edge API authentication and fail closed on exposed binds. The edge
    // API exposes command execution, so an unauthenticated, internet-reachable
    // instance is a remote-code-execution surface.
    let api_token = env_value("SECUREYEOMAN_EDGE_API_TOKEN");
    let dev_mode = std::env::var("SY_EDGE_DEV_MODE").is_ok_and(|v| v == "true" || v == "1");
    let bind_is_loopback = host
        .parse::<IpAddr>()
        .map(|ip| ip.is_loopback())
        .unwrap_or(false);
    if api_token.is_none() && !dev_mode && !bind_is_loopback {
        tracing::error!(
            host = %host,
            "refusing to start: edge API exposes command execution but no \
             SECUREYEOMAN_EDGE_API_TOKEN is set and the bind address is not loopback. Set a \
             token, bind to 127.0.0.1, or set SY_EDGE_DEV_MODE=true to run unauthenticated on a \
             trusted network."
        );
        std::process::exit(1);
    }
    if api_token.is_none() && dev_mode {
        warn!(
            "SY_EDGE_DEV_MODE enabled — edge API is UNAUTHENTICATED; use only on a trusted network"
        );
    }
    let auth = server::EdgeAuth {
        token: api_token,
        dev_mode,
    };

    // Start background tasks
    let metrics_handle = metrics_collector.start();
    let scheduler_handle = scheduler.start(llm_client.clone(), messenger.clone());

    // Register with parent if configured
    let parent = parent_url.or_else(|| env_value("SECUREYEOMAN_PARENT_URL"));
    if let Some(ref url) = parent {
        let token = env_value("SECUREYEOMAN_EDGE_TOKEN");
        match parent::Parent::new(url, token, &host, port, &caps) {
            Ok(parent) => {
                tokio::spawn(parent.keep_in_touch(parent::HEARTBEAT));
            }
            Err(e) => {
                tracing::error!(parent_url = %url, error = %e, "Not registering with the parent");
            }
        }

        // Start mDNS advertising
        mdns::advertise(&caps, port);

        // Start cert pinning
        certpin::init_pin(url);

        // Start update loop
        let update_url = url.clone();
        let update_arch = caps.arch.clone();
        tokio::spawn(async move {
            updater::update_loop(&update_url, &update_arch).await;
        });
    }

    // Build and run HTTP server
    let state = server::AppState {
        capabilities: caps,
        metrics: metrics_collector,
        memory: memory_store,
        sandbox: sandbox_mgr,
        llm: llm_client,
        messenger,
        scheduler,
        a2a: a2a_manager,
        rate_limiter,
        auth,
    };

    let app = server::build_router(state);

    let addr = format!("{host}:{port}");
    let listener = tokio::net::TcpListener::bind(&addr)
        .await
        .unwrap_or_else(|e| {
            tracing::error!(addr = %addr, error = %e, "Failed to bind");
            std::process::exit(1);
        });

    info!(addr = %addr, "SecureYeoman Edge ready");

    // Graceful shutdown on SIGINT/SIGTERM
    let shutdown = async {
        #[cfg(unix)]
        {
            use tokio::signal::unix::{SignalKind, signal};
            // systemd and Docker stop a service with SIGTERM.
            match signal(SignalKind::terminate()) {
                Ok(mut term) => tokio::select! {
                    _ = tokio::signal::ctrl_c() => {}
                    _ = term.recv() => {}
                },
                Err(e) => {
                    warn!("cannot listen for SIGTERM: {e}");
                    let _ = tokio::signal::ctrl_c().await;
                }
            }
        }
        #[cfg(not(unix))]
        let _ = tokio::signal::ctrl_c().await;
        info!("Shutdown signal received");
    };

    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown)
    .await
    .unwrap_or_else(|e| {
        tracing::error!(error = %e, "Server error");
    });

    // Cleanup
    metrics_handle.abort();
    scheduler_handle.abort();
    info!("SecureYeoman Edge shutdown complete");
}

async fn run_register(parent_url: &str, token: Option<String>) {
    let token = token.or_else(|| env_value("SECUREYEOMAN_EDGE_TOKEN"));
    let (port, host) = listen_from_env();
    let caps = capabilities::detect();

    let registered = match parent::Parent::new(parent_url, token, &host, port, &caps) {
        Ok(parent) => parent.register().await,
        Err(e) => Err(e),
    };
    match registered {
        Ok(registered) => {
            info!(parent_url, peer_id = %registered.peer, "Registration successful");
            println!("Registered with {parent_url} as peer {}", registered.peer);
        }
        Err(e) => {
            tracing::error!(parent_url, error = %e, "Registration failed");
            std::process::exit(1);
        }
    }
}

fn run_status() {
    let caps = capabilities::detect();
    println!("{}", serde_json::to_string_pretty(&caps).unwrap());
}
