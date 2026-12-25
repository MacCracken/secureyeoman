//! Application state shared across all handlers via axum State extractor.

use crate::types::CoreConfig;
use sqlx::PgPool;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::broadcast;

use crate::auth::jwt::JwtConfig;
use crate::auth::middleware::{AuthContext, AuthMethod};
use crate::auth::oidc::OidcRuntime;
use crate::auth::principal::Refusal;
use crate::brain::embedding::{
    EmbeddingProvider, NoopEmbeddingProvider, OllamaEmbeddingProvider, OpenAiEmbeddingProvider,
};
use crate::brain::manager::{BrainConfig, BrainManager};
use crate::brain::pg_vector::{DynVectorStore, PgVectorStore};
use crate::middleware::backpressure::BackpressureState;
use crate::middleware::fingerprinting::FingerprintState;
use crate::middleware::ip_reputation::IpReputationState;
use crate::middleware::request_stats::RequestStats;
use crate::privacy::ClassificationEngine;
use crate::types::config::env_value;
use webauthn_rs::Webauthn;
use webauthn_rs::prelude::{PasskeyAuthentication, PasskeyRegistration};

/// Type-erased brain manager for use in AppState.
/// Uses dynamic dispatch so AppState doesn't need generics.
/// Uses DynVectorStore which dispatches to InMemory or Postgres at runtime.
pub type DynBrainManager = BrainManager<DynEmbeddingProvider, DynVectorStore>;

/// Dynamic dispatch wrapper for embedding providers.
pub struct DynEmbeddingProvider(Box<dyn EmbeddingProviderDyn>);

trait EmbeddingProviderDyn: Send + Sync {
    fn embed_dyn<'a>(
        &'a self,
        texts: &'a [String],
    ) -> std::pin::Pin<
        Box<dyn std::future::Future<Output = crate::brain::embedding::EmbedResult> + Send + 'a>,
    >;
    fn dimensions_dyn(&self) -> usize;
    fn name_dyn(&self) -> &str;
}

impl<T: EmbeddingProvider + 'static> EmbeddingProviderDyn for T {
    fn embed_dyn<'a>(
        &'a self,
        texts: &'a [String],
    ) -> std::pin::Pin<
        Box<dyn std::future::Future<Output = crate::brain::embedding::EmbedResult> + Send + 'a>,
    > {
        Box::pin(self.embed(texts))
    }
    fn dimensions_dyn(&self) -> usize {
        self.dimensions()
    }
    fn name_dyn(&self) -> &str {
        self.name()
    }
}

impl EmbeddingProvider for DynEmbeddingProvider {
    async fn embed(&self, texts: &[String]) -> crate::brain::embedding::EmbedResult {
        self.0.embed_dyn(texts).await
    }
    fn dimensions(&self) -> usize {
        self.0.dimensions_dyn()
    }
    fn name(&self) -> &str {
        self.0.name_dyn()
    }
}

impl DynEmbeddingProvider {
    pub fn new<T: EmbeddingProvider + 'static>(provider: T) -> Self {
        Self(Box::new(provider))
    }
}

/// Shared application state — cloned into every request via `Arc`.
#[derive(Clone)]
pub struct AppState {
    inner: Arc<AppStateInner>,
}

/// Payload for the event bridge broadcast channel.
#[derive(Clone, Debug)]
pub struct BridgeEvent {
    pub event: String,
    pub data: String,
    pub source: String,
}

/// How long an answer to "is the database up" is reused. The probes that ask
/// are unauthenticated and must not be able to tie up the pool.
const DB_CHECK_TTL: Duration = Duration::from_secs(3);
/// Longest wait for a connection and a trivial query together.
const DB_CHECK_TIMEOUT: Duration = Duration::from_millis(1500);

struct AppStateInner {
    pub config: CoreConfig,
    pub jwt_config: JwtConfig,
    /// SHA-256 of the MCP service's API key, if one is configured.
    mcp_key_hash: Option<String>,
    pub db_pool: Option<PgPool>,
    /// The deployment names a database, so its absence is a fault.
    pub db_expected: bool,
    /// When the database was last asked whether it is up, and the answer.
    db_check: tokio::sync::Mutex<Option<(Instant, bool)>>,
    /// Counted at the edge of the server, reported by `/metrics`.
    pub request_stats: RequestStats,
    /// The built dashboard to serve, if this install has one.
    pub dashboard_dist: Option<PathBuf>,
    pub started_at: Instant,
    pub version: String,
    pub allow_remote_access: bool,
    /// The proxies whose `X-Forwarded-For` names the client
    /// (`SECUREYEOMAN_TRUSTED_PROXIES`); empty by default, when the header is
    /// attacker-controlled and ignored.
    pub trusted_proxies: crate::middleware::client_ip::TrustedProxies,
    pub backpressure: BackpressureState,
    /// In-memory cache of revoked JTIs (avoids a DB hit per request), each mapped
    /// to the token's own expiry in Unix ms — past that the token is dead anyway,
    /// so the entry can be pruned.
    pub revoked_tokens: Arc<dashmap::DashMap<String, i64>>,
    pub fingerprint: FingerprintState,
    /// Heuristic bot scoring (feeds IP reputation). Opt-in: it scores every
    /// non-browser client — API-key scripts, MCP, sy-edge — as a bot.
    pub fingerprint_enabled: bool,
    pub ip_reputation: Option<IpReputationState>,
    /// DLP/PII classification engine — compiled once (regexes are not cheap).
    pub pii_engine: Arc<ClassificationEngine>,
    /// WebAuthn relying-party instance + in-flight ceremony state.
    pub webauthn: Arc<Webauthn>,
    pub webauthn_reg: Arc<WebauthnRegStore>,
    pub webauthn_auth: Arc<WebauthnAuthStore>,
    /// OIDC SSO runtime — `Some` only when `OIDC_*` env vars are configured.
    pub oidc: Option<Arc<OidcRuntime>>,
    pub bridge_tx: broadcast::Sender<BridgeEvent>,
    /// The texts being edited over `/ws/collab`.
    collab_rooms: crate::routes::ws_collab::Rooms,
    /// The persistent audit chain (set with the database).
    pub audit: Option<Arc<crate::audit::AuditTrail>>,
    /// The background audit writer's queue, started by the first event.
    audit_tx: std::sync::OnceLock<tokio::sync::mpsc::Sender<crate::db::audit::NewAuditEntry>>,
    /// Events dropped because the writer's queue was full.
    audit_dropped: std::sync::atomic::AtomicU64,
    pub brain: Option<Arc<DynBrainManager>>,
}

/// The well-known development JWT secret that must never sign tokens in an
/// exposed deployment — anyone with it could forge admin tokens.
pub const DEV_JWT_PLACEHOLDER: &str = "dev-jwt-secret-change-in-production!!";

/// Whether a JWT signing secret is strong enough: at least 32 bytes and not the
/// well-known development placeholder.
pub fn is_strong_jwt_secret(secret: &str) -> bool {
    secret.len() >= 32 && secret != DEV_JWT_PLACEHOLDER
}

/// The rotation grace secret from `SECUREYEOMAN_JWT_SECRET_PREVIOUS`, if it
/// may be trusted. Tokens it signed keep validating, so a weak one (left blank
/// after a rotation, short, or the dev placeholder) would let anyone mint an
/// admin token; it is ignored with a warning instead.
fn previous_jwt_secret(current: &str) -> Option<String> {
    let previous = std::env::var("SECUREYEOMAN_JWT_SECRET_PREVIOUS").ok()?;
    if previous.is_empty() || previous == current {
        return None;
    }
    if !is_strong_jwt_secret(&previous) {
        tracing::warn!(
            "SECUREYEOMAN_JWT_SECRET_PREVIOUS is too weak (need >= 32 bytes and not the dev \
             placeholder); ignoring it, so tokens it signed are no longer accepted"
        );
        return None;
    }
    Some(previous)
}

/// The user the MCP service acts as.
pub const MCP_SERVICE_USER: &str = "mcp-service";

/// The hash of the MCP service's API key, `MCP_CORE_API_KEY`. The key is the
/// operator's: the same value is set for this server and for the MCP service.
/// One that is short enough to guess is not accepted.
fn mcp_service_key_hash() -> Option<String> {
    let key = std::env::var("MCP_CORE_API_KEY").ok()?;
    let key = key.trim();
    if key.is_empty() {
        return None;
    }
    if key.len() < MIN_MCP_KEY_BYTES {
        tracing::warn!(
            "MCP_CORE_API_KEY is too weak (need >= {MIN_MCP_KEY_BYTES} bytes); ignoring it, so the \
             MCP service cannot sign in with it. Generate one with: openssl rand -hex 32"
        );
        return None;
    }
    Some(crate::crypto::sha256(key.as_bytes()))
}

const MIN_MCP_KEY_BYTES: usize = 32;

/// Generate a cryptographically-random ephemeral JWT secret (48 bytes, base64).
fn generate_ephemeral_secret() -> String {
    use base64::Engine;
    let mut bytes = [0u8; 48];
    rand::fill(&mut bytes);
    base64::engine::general_purpose::STANDARD_NO_PAD.encode(bytes)
}

/// In-flight WebAuthn ceremony state, keyed by user id, with a creation instant
/// for TTL eviction (ceremonies are short-lived; ~60s challenge timeout).
pub type WebauthnRegStore = dashmap::DashMap<String, (PasskeyRegistration, Instant)>;
pub type WebauthnAuthStore = dashmap::DashMap<String, (PasskeyAuthentication, Instant)>;

/// Build the OIDC runtime from `OIDC_*` env vars, or `None` if unconfigured.
fn build_oidc() -> Option<Arc<OidcRuntime>> {
    let config = crate::auth::oidc::OidcConfig::from_env()?;
    match OidcRuntime::new(config) {
        Ok(rt) => {
            tracing::info!("OIDC SSO configured");
            Some(Arc::new(rt))
        }
        Err(e) => {
            tracing::warn!(error = %e, "OIDC configured but runtime init failed; SSO disabled");
            None
        }
    }
}

/// Build the WebAuthn relying-party instance from `SECUREYEOMAN_RP_ID` /
/// `SECUREYEOMAN_RP_ORIGIN` (defaults: localhost). `rp_id` is the registrable
/// domain (no scheme/port); `rp_origin` must match the browser's `window.origin`.
/// Falls back to a valid localhost config (with a warning) if the env values are
/// invalid, so the server always has a usable instance.
fn build_webauthn() -> Webauthn {
    use webauthn_rs::WebauthnBuilder;
    use webauthn_rs::prelude::Url;

    let rp_id = env_value("SECUREYEOMAN_RP_ID").unwrap_or_else(|| "localhost".to_string());
    let rp_origin_str =
        env_value("SECUREYEOMAN_RP_ORIGIN").unwrap_or_else(|| "http://localhost:18789".to_string());

    let built = Url::parse(&rp_origin_str).ok().and_then(|origin| {
        WebauthnBuilder::new(&rp_id, &origin)
            .and_then(|b| b.rp_name("SecureYeoman").build())
            .ok()
    });

    match built {
        Some(w) => w,
        None => {
            tracing::warn!(
                rp_id = %rp_id,
                rp_origin = %rp_origin_str,
                "invalid WebAuthn RP config; falling back to http://localhost"
            );
            let origin = Url::parse("http://localhost").expect("static localhost url");
            WebauthnBuilder::new("localhost", &origin)
                .and_then(|b| b.build())
                .expect("localhost WebAuthn config is always valid")
        }
    }
}

/// How many audit events may wait for the writer.
pub const AUDIT_QUEUE: usize = 4096;
/// The most events the writer appends in one transaction.
const AUDIT_BATCH: usize = 256;

/// Append queued audit events until every sender is gone.
async fn audit_writer(
    mut rx: tokio::sync::mpsc::Receiver<crate::db::audit::NewAuditEntry>,
    pool: PgPool,
    trail: Arc<crate::audit::AuditTrail>,
) {
    let mut batch = Vec::with_capacity(AUDIT_BATCH);
    while rx.recv_many(&mut batch, AUDIT_BATCH).await > 0 {
        if let Err(e) = crate::db::audit::append_batch(&pool, trail.signing_key(), &batch).await {
            tracing::error!(error = %e, events = batch.len(), "could not record audit events");
        }
        batch.clear();
    }
}

impl AppState {
    pub fn new(config: CoreConfig) -> Self {
        // Resolve the JWT signing secret. We NEVER fall back to a known/guessable
        // value — a hardcoded secret would let anyone forge admin tokens. When the
        // env secret is absent or weak we synthesize a random ephemeral secret
        // (tokens then don't survive a restart). main() additionally REFUSES to
        // boot exposed (non-loopback / remote-access) without a strong secret.
        let jwt_secret = match env_value("SECUREYEOMAN_JWT_SECRET") {
            Some(s) if is_strong_jwt_secret(&s) => s,
            Some(_) => {
                tracing::warn!(
                    "SECUREYEOMAN_JWT_SECRET is too weak (need >= 32 bytes and not the dev \
                     placeholder); using a random ephemeral secret for this run"
                );
                generate_ephemeral_secret()
            }
            None => {
                tracing::warn!(
                    "SECUREYEOMAN_JWT_SECRET not set; using a random ephemeral secret for this \
                     run — issued tokens will not survive a restart. Set SECUREYEOMAN_JWT_SECRET \
                     in any persistent or exposed deployment."
                );
                generate_ephemeral_secret()
            }
        };

        let previous_secret = previous_jwt_secret(&jwt_secret);
        let jwt_config = JwtConfig {
            secret: jwt_secret,
            previous_secret,
            ..Default::default()
        };

        // The channel keeps this many of the latest events for its slowest
        // reader, and an event can be a video frame.
        let (bridge_tx, _) = broadcast::channel(256);

        Self {
            inner: Arc::new(AppStateInner {
                db_expected: config.database_configured(),
                config,
                jwt_config,
                mcp_key_hash: mcp_service_key_hash(),
                db_pool: None,
                db_check: tokio::sync::Mutex::new(None),
                request_stats: RequestStats::default(),
                dashboard_dist: crate::middleware::dashboard::dist_from_env(),
                started_at: Instant::now(),
                version: env!("CARGO_PKG_VERSION").to_string(),
                allow_remote_access: std::env::var("SECUREYEOMAN_ALLOW_REMOTE_ACCESS")
                    .ok()
                    .is_some_and(|v| v == "true" || v == "1"),
                trusted_proxies: crate::middleware::client_ip::TrustedProxies::from_env(),
                backpressure: BackpressureState::new(),
                revoked_tokens: Arc::new(dashmap::DashMap::new()),
                fingerprint: FingerprintState::new(),
                fingerprint_enabled: std::env::var("SECUREYEOMAN_FINGERPRINT_ENABLED")
                    .ok()
                    .is_some_and(|v| v == "true" || v == "1"),
                ip_reputation: Some(IpReputationState::default()),
                pii_engine: Arc::new(ClassificationEngine::new()),
                webauthn: Arc::new(build_webauthn()),
                webauthn_reg: Arc::new(WebauthnRegStore::new()),
                webauthn_auth: Arc::new(WebauthnAuthStore::new()),
                oidc: build_oidc(),
                bridge_tx,
                collab_rooms: Default::default(),
                audit: None,
                audit_tx: std::sync::OnceLock::new(),
                audit_dropped: std::sync::atomic::AtomicU64::new(0),
                brain: None,
            }),
        }
    }

    /// Set the database pool and initialize managers.
    pub fn with_db(mut self, pool: PgPool) -> Self {
        let brain = Self::create_brain(&pool, Self::create_embedding_provider());

        let inner = Arc::get_mut(&mut self.inner).unwrap();
        // Read here, after main() has loaded persisted secrets from the DB.
        inner.audit = Some(Arc::new(crate::audit::AuditTrail::from_env(
            &inner.jwt_config.secret,
        )));
        inner.db_pool = Some(pool);
        inner.brain = Some(Arc::new(brain));
        self
    }

    fn create_brain(pool: &PgPool, embedding: DynEmbeddingProvider) -> DynBrainManager {
        let vector_store =
            DynVectorStore::Postgres(PgVectorStore::new(pool.clone(), "default".to_string()));
        BrainManager::new(
            pool.clone(),
            "default".to_string(),
            BrainConfig::default(),
            embedding,
            vector_store,
        )
    }

    /// Embed with `provider` instead of the configured one (useful for
    /// testing); after [`Self::with_db`].
    pub fn with_embeddings(mut self, provider: impl EmbeddingProvider + 'static) -> Self {
        let inner = Arc::get_mut(&mut self.inner).unwrap();
        inner.brain = inner
            .db_pool
            .as_ref()
            .map(|pool| Self::create_brain(pool, DynEmbeddingProvider::new(provider)))
            .map(Arc::new);
        self
    }

    /// The persistent audit chain, when a database is configured.
    pub fn audit(&self) -> Option<&Arc<crate::audit::AuditTrail>> {
        self.inner.audit.as_ref()
    }

    /// Record an audit event in the background. Request handling never
    /// waits on the chain: one writer task appends queued events in order, in
    /// batches, on one connection at a time, so a burst of events (failed
    /// logins, RBAC denials) cannot tie up the pool waiting on the chain lock.
    /// Past [`AUDIT_QUEUE`] queued events, new ones are dropped and counted.
    pub fn audit_event(&self, entry: crate::db::audit::NewAuditEntry) {
        let (Some(pool), Some(trail)) = (self.db(), self.audit()) else {
            return;
        };
        let tx = self.inner.audit_tx.get_or_init(|| {
            let (tx, rx) = tokio::sync::mpsc::channel(AUDIT_QUEUE);
            tokio::spawn(audit_writer(rx, pool.clone(), trail.clone()));
            tx
        });
        match tx.try_send(entry) {
            Ok(()) => {}
            Err(tokio::sync::mpsc::error::TrySendError::Full(entry)) => {
                let dropped = self
                    .inner
                    .audit_dropped
                    .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                if dropped.is_multiple_of(1000) {
                    tracing::warn!(
                        event = %entry.event,
                        dropped_total = dropped + 1,
                        "audit queue full; dropping audit events"
                    );
                }
            }
            Err(tokio::sync::mpsc::error::TrySendError::Closed(entry)) => {
                tracing::error!(event = %entry.event, "audit writer stopped; event not recorded");
            }
        }
    }

    /// Audit events dropped because the writer's queue was full.
    pub fn audit_events_dropped(&self) -> u64 {
        self.inner
            .audit_dropped
            .load(std::sync::atomic::Ordering::Relaxed)
    }

    pub fn db(&self) -> Option<&PgPool> {
        self.inner.db_pool.as_ref()
    }

    /// Whether the database answers, asked at most every few seconds. `false`
    /// without one.
    pub async fn database_up(&self) -> bool {
        let Some(pool) = self.db() else {
            return false;
        };
        // Held while asking, so that a burst of probes is one query.
        let mut last = self.inner.db_check.lock().await;
        if let Some((at, up)) = *last
            && at.elapsed() < DB_CHECK_TTL
        {
            return up;
        }
        let query = sqlx::query("SELECT 1").execute(pool);
        let up = matches!(
            tokio::time::timeout(DB_CHECK_TIMEOUT, query).await,
            Ok(Ok(_))
        );
        *last = Some((Instant::now(), up));
        up
    }

    /// The texts being edited over `/ws/collab` on this server.
    pub(crate) fn collab_rooms(&self) -> &crate::routes::ws_collab::Rooms {
        &self.inner.collab_rooms
    }

    /// API request counters since the server started.
    pub fn request_stats(&self) -> &RequestStats {
        &self.inner.request_stats
    }

    /// The built dashboard this server hands out, if there is one.
    pub fn dashboard_dist(&self) -> Option<&PathBuf> {
        self.inner.dashboard_dist.as_ref()
    }

    pub fn allow_remote_access(&self) -> bool {
        self.inner.allow_remote_access
    }

    /// The proxies trusted to report the client address in `X-Forwarded-For`.
    pub fn trusted_proxies(&self) -> &crate::middleware::client_ip::TrustedProxies {
        &self.inner.trusted_proxies
    }

    pub fn backpressure(&self) -> &BackpressureState {
        &self.inner.backpressure
    }

    pub fn fingerprint(&self) -> &FingerprintState {
        &self.inner.fingerprint
    }

    /// Whether heuristic bot fingerprinting is on (`SECUREYEOMAN_FINGERPRINT_ENABLED`).
    pub fn fingerprint_enabled(&self) -> bool {
        self.inner.fingerprint_enabled
    }

    pub fn ip_reputation(&self) -> Option<&IpReputationState> {
        self.inner.ip_reputation.as_ref()
    }

    /// The shared DLP/PII classification engine.
    pub fn pii_engine(&self) -> &ClassificationEngine {
        &self.inner.pii_engine
    }

    /// The WebAuthn relying-party instance.
    pub fn webauthn(&self) -> &Webauthn {
        &self.inner.webauthn
    }

    /// In-flight WebAuthn registration ceremony state (keyed by user id).
    pub fn webauthn_reg(&self) -> &WebauthnRegStore {
        &self.inner.webauthn_reg
    }

    /// In-flight WebAuthn authentication ceremony state (keyed by user id).
    pub fn webauthn_auth(&self) -> &WebauthnAuthStore {
        &self.inner.webauthn_auth
    }

    /// The OIDC SSO runtime, if configured via `OIDC_*` env vars.
    pub fn oidc(&self) -> Option<&Arc<OidcRuntime>> {
        self.inner.oidc.as_ref()
    }

    /// Whether a token JTI has been revoked (cache → DB fallback).
    ///
    /// `Err` means the database could not answer. Callers must then refuse
    /// the token: the cache only holds this instance's revocations since it
    /// started, so a logged-out token would otherwise pass during a DB fault.
    pub async fn is_token_revoked(&self, jti: &str) -> Result<bool, sqlx::Error> {
        if self.inner.revoked_tokens.contains_key(jti) {
            return Ok(true);
        }
        let Some(pool) = self.db() else {
            // Only a server that is meant to run without a database can take
            // the absence of a revocation list for "nothing was revoked".
            return if self.inner.db_expected {
                tracing::error!("no database to look up token revocations in; refusing the token");
                Err(sqlx::Error::PoolClosed)
            } else {
                Ok(false)
            };
        };
        match crate::db::auth::token_revocation_expiry(pool, jti).await {
            Ok(Some(expires_at)) => {
                self.cache_revocation(jti, expires_at);
                Ok(true)
            }
            Ok(None) => Ok(false),
            Err(e) => {
                tracing::error!(error = %e, "token revocation lookup failed; refusing the token");
                Err(e)
            }
        }
    }

    /// Revoke a token by JTI until `expires_at` (Unix ms — the token's own
    /// expiry), in the cache and the DB. `false` when the DB write failed: the
    /// token is then dead on this instance only, until it expires or restarts.
    pub async fn revoke_token(&self, jti: &str, user_id: &str, expires_at: i64) -> bool {
        self.cache_revocation(jti, expires_at);
        let Some(pool) = self.db() else {
            return !self.inner.db_expected;
        };
        match crate::db::auth::revoke_token(pool, jti, user_id, expires_at).await {
            Ok(()) => true,
            Err(e) => {
                tracing::error!(error = %e, "could not persist a token revocation");
                false
            }
        }
    }

    /// Single-use redemption: atomically revoke `jti` and report whether *this*
    /// call did so. `false` means it was already revoked (a replay, or a token
    /// ended by logout). `Err` means the database could not record it: the
    /// token must be refused for now, but is not used up. Nor is one whose
    /// request was given up on before the database answered, so the cache only
    /// learns of the redemption afterwards.
    pub async fn consume_token(
        &self,
        jti: &str,
        user_id: &str,
        expires_at: i64,
    ) -> Result<bool, sqlx::Error> {
        let revoked = &self.inner.revoked_tokens;
        if revoked.contains_key(jti) {
            return Ok(false);
        }
        let Some(pool) = self.db() else {
            return if self.inner.db_expected {
                tracing::error!("no database to record a token redemption in; refusing the token");
                Err(sqlx::Error::PoolClosed)
            } else {
                // Without a database the cache is the whole list.
                Ok(revoked.insert(jti.to_string(), expires_at).is_none())
            };
        };
        // The DB is authoritative across instances and restarts.
        match crate::db::auth::revoke_token_once(pool, jti, user_id, expires_at).await {
            Ok(first) => {
                self.cache_revocation(jti, expires_at);
                Ok(first)
            }
            Err(e) => {
                tracing::error!(error = %e, "could not record a token redemption");
                Err(e)
            }
        }
    }

    fn cache_revocation(&self, jti: &str, expires_at: i64) {
        let cache = &self.inner.revoked_tokens;
        cache.insert(jti.to_string(), expires_at);
        // Amortised pruning: tokens past their expiry fail validation anyway.
        if cache.len() > 1024 && cache.len().is_power_of_two() {
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as i64;
            cache.retain(|_, exp| *exp > now);
        }
    }

    /// Override the remote access setting (useful for testing).
    pub fn with_allow_remote_access(mut self, allow: bool) -> Self {
        let inner = Arc::get_mut(&mut self.inner).unwrap();
        inner.allow_remote_access = allow;
        self
    }

    /// Override the fingerprinting opt-in (useful for testing).
    pub fn with_fingerprint_enabled(mut self, enabled: bool) -> Self {
        let inner = Arc::get_mut(&mut self.inner).unwrap();
        inner.fingerprint_enabled = enabled;
        self
    }

    /// Serve the dashboard built into `dist` (useful for testing).
    pub fn with_dashboard_dist(mut self, dist: impl Into<PathBuf>) -> Self {
        let inner = Arc::get_mut(&mut self.inner).unwrap();
        inner.dashboard_dist = Some(dist.into());
        self
    }

    /// Override the trusted proxies (useful for testing).
    pub fn with_trusted_proxies(
        mut self,
        proxies: crate::middleware::client_ip::TrustedProxies,
    ) -> Self {
        let inner = Arc::get_mut(&mut self.inner).unwrap();
        inner.trusted_proxies = proxies;
        self
    }

    /// Override the JWT signing secret (useful for tests, which need a known,
    /// strong secret that matches the tokens they issue).
    pub fn with_jwt_secret(mut self, secret: impl Into<String>) -> Self {
        let inner = Arc::get_mut(&mut self.inner).unwrap();
        inner.jwt_config.secret = secret.into();
        self
    }

    /// Set the MCP service's API key (useful for testing).
    pub fn with_mcp_api_key(mut self, key: &str) -> Self {
        let inner = Arc::get_mut(&mut self.inner).unwrap();
        inner.mcp_key_hash = Some(crate::crypto::sha256(key.as_bytes()));
        self
    }

    /// Get the brain manager (memory, knowledge, RAG).
    pub fn brain(&self) -> Option<&Arc<DynBrainManager>> {
        self.inner.brain.as_ref()
    }

    /// Create the embedding provider based on environment configuration.
    fn create_embedding_provider() -> DynEmbeddingProvider {
        // Priority: OPENAI_API_KEY → OLLAMA_HOST → HOOSH_URL → noop
        if let Some(api_key) = env_value("OPENAI_API_KEY") {
            let model = env_value("EMBEDDING_MODEL");
            tracing::info!(provider = "openai", "embedding provider initialized");
            return DynEmbeddingProvider::new(OpenAiEmbeddingProvider::openai(
                &api_key,
                model.as_deref(),
            ));
        }

        if let Some(base_url) = env_value("OLLAMA_HOST").or_else(|| env_value("OLLAMA_URL")) {
            let config = crate::brain::embedding::OllamaEmbeddingConfig {
                base_url,
                model: env_value("OLLAMA_EMBED_MODEL").unwrap_or_else(|| "all-minilm".to_string()),
            };
            tracing::info!(
                provider = "ollama",
                model = config.model,
                "embedding provider initialized"
            );
            return DynEmbeddingProvider::new(OllamaEmbeddingProvider::new(config));
        }

        let hoosh_url = env_value("HOOSH_URL").or_else(|| env_value("AGNOS_GATEWAY_URL"));
        if hoosh_url.is_some() {
            let api_key = env_value("AGNOS_GATEWAY_API_KEY");
            tracing::info!(provider = "hoosh", "embedding provider initialized");
            return DynEmbeddingProvider::new(OpenAiEmbeddingProvider::hoosh(
                hoosh_url.as_deref(),
                api_key,
            ));
        }

        tracing::warn!("no embedding provider configured — using noop (no vector search)");
        DynEmbeddingProvider::new(NoopEmbeddingProvider)
    }

    pub fn config(&self) -> &CoreConfig {
        &self.inner.config
    }

    pub fn jwt_config(&self) -> &JwtConfig {
        &self.inner.jwt_config
    }

    pub fn uptime_seconds(&self) -> f64 {
        self.inner.started_at.elapsed().as_secs_f64()
    }

    pub fn version(&self) -> &str {
        &self.inner.version
    }

    /// Get a new receiver for the event bridge broadcast channel.
    pub fn bridge_subscribe(&self) -> broadcast::Receiver<BridgeEvent> {
        self.inner.bridge_tx.subscribe()
    }

    /// How many event bridge SSE clients are connected.
    pub fn bridge_subscriber_count(&self) -> usize {
        self.inner.bridge_tx.receiver_count()
    }

    /// Broadcast an event to all connected event bridge SSE clients.
    pub fn bridge_broadcast(&self, event: BridgeEvent) -> usize {
        self.inner.bridge_tx.send(event).unwrap_or(0)
    }

    /// Validate an API key: the MCP service's, else by SHA-256 hash lookup
    /// against the database. A key that the database cannot look up is
    /// [`Refusal::Unavailable`], not wrong.
    pub async fn validate_api_key(&self, api_key: &str) -> Result<AuthContext, Refusal> {
        // SHA-256 hash the incoming key
        let hash = crate::crypto::sha256(api_key.as_bytes());

        if let Some(mcp) = &self.inner.mcp_key_hash
            && crate::crypto::secure_compare(hash.as_bytes(), mcp.as_bytes())
        {
            return Ok(AuthContext {
                user_id: MCP_SERVICE_USER.to_string(),
                role: "service".to_string(),
                // Not in TS, where the service could not store the copies of its
                // SSH keys that it asks for at its start. This key alone gets it,
                // not its role, and `/api/v1/secrets` refuses it every other name.
                role_grants: vec!["secrets:write".to_string()],
                base_role: "service".to_string(),
                permissions: Vec::new(),
                auth_method: AuthMethod::ApiKey,
                jti: None,
                exp: None,
            });
        }

        const UNKNOWN: Refusal = Refusal::Invalid("Unknown API key");
        let pool = self.db().ok_or(UNKNOWN)?;

        // Look up the hash in the database
        let row = crate::db::auth::find_api_key_by_hash(pool, &hash)
            .await
            .map_err(|e| {
                tracing::error!(error = %e, "could not look up an API key; refusing it");
                Refusal::Unavailable("The API key cannot be checked at the moment")
            })?
            .ok_or(UNKNOWN)?;

        // The key acts as its owner, with the role it was minted for and no
        // more than its owner may do. A deactivated owner's key is refused.
        let (principal, permissions) =
            crate::auth::principal::resolve_api_key(pool, &row.user_id, &row.role).await?;

        // Update last_used_at in background (don't block auth)
        let pool_clone = pool.clone();
        let key_id = row.id.clone();
        tokio::spawn(async move {
            let _ = crate::db::auth::touch_api_key(&pool_clone, &key_id).await;
        });

        Ok(AuthContext {
            user_id: row.user_id,
            base_role: principal.role.clone(),
            role: principal.role,
            role_grants: principal.role_grants,
            permissions,
            auth_method: AuthMethod::ApiKey,
            jti: None,
            exp: None,
        })
    }
}
