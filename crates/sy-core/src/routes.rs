//! Route handlers — organized by domain.
//!
//! Each domain module (auth, brain, soul, etc.) will get its own submodule
//! as routes are migrated from TypeScript.

pub mod a2a;
pub mod access_review;
pub mod agents;
pub mod alerts;
pub mod analytics;
pub mod audit;
pub mod auth;
pub mod backup;
pub mod brain;
pub mod chat;
pub mod dlp;
pub mod edge;
pub mod event_bridge;
pub mod execution;
pub mod experiments;
pub mod extensions;
pub mod federation;
pub mod forge;
pub mod gateway;
pub mod github;
pub mod gmail;
pub mod google_calendar;
pub mod health;
pub mod ifran_proxy;
pub mod integrations;
pub mod internal;
pub mod jira;
pub mod linear;
pub mod marketplace;
pub mod mcp;
pub mod metrics;
pub mod models;
pub mod notifications;
pub mod notion;
pub mod photisnadi;
pub mod proactive;
pub mod risk;
pub mod sandbox;
pub mod security;
pub mod soul;
pub mod soul_skills;
pub mod spirit;
pub mod sra;
pub mod strategies;
pub mod tasks;
pub mod tenants;
pub mod todoist;
pub mod trading;
pub mod training;
pub mod twitter;
pub mod workflow;
pub mod workspace;
pub mod ws_auth;
pub mod ws_collab;
pub mod ws_conn;
pub mod ws_metrics;
pub mod ws_video;

pub mod chaos;
pub mod dashboards;
pub mod desktop;
pub mod group_chat;
pub mod intent;
pub mod license;
pub mod outbound_webhooks;
pub mod provider_accounts;
pub mod responsible_ai;
pub mod scim;
pub mod shruti;
pub mod simulation;
pub mod webhook_transforms;

pub mod browser;
pub mod diagnostics;
pub mod ecosystem;
pub mod editor;
pub mod events;
pub mod personalities;
pub mod replay_jobs;
pub mod routing_rules;
pub mod terminal;
pub mod users;
pub mod voice;

pub mod admin_settings;
pub mod eval;
pub mod iac;
pub mod multimodal;
pub mod policy_as_code;

pub mod agent_replay;
pub mod agent_runs;
pub mod ai_batch;
pub mod autonomy;
pub mod capture;
pub mod comms;
pub mod compliance;
pub mod reports;
pub mod video_stream;

pub mod athi;
pub mod security_ml;

mod forge_provider;
pub(crate) mod respond;
mod risk_report;

/// `?limit=&offset=` under the TS `parsePagination` rules: a missing or
/// non-positive limit takes the endpoint's default, anything over 100 is
/// clamped, and a negative offset reads as 0.
#[derive(Debug, Default, serde::Deserialize)]
pub(crate) struct Page {
    pub limit: Option<i64>,
    pub offset: Option<i64>,
}

impl Page {
    pub(crate) fn limit(&self, default: i64) -> i64 {
        match self.limit {
            Some(l) if l >= 1 => l.min(100),
            _ => default,
        }
    }

    pub(crate) fn offset(&self) -> i64 {
        self.offset.unwrap_or(0).max(0)
    }
}

/// 501 for an operation the API names but this server does not carry out.
/// `message` is what clients show; it says so instead of a made-up success.
pub(crate) fn not_implemented(what: &str) -> axum::response::Response {
    respond::not_implemented(&format!("{what} is not implemented on this server yet"))
}

/// Record what the authenticated caller did in the audit chain.
pub(crate) fn audit_action(
    state: &crate::state::AppState,
    auth: Option<axum::Extension<crate::auth::middleware::AuthContext>>,
    event: &str,
    message: &str,
    metadata: serde_json::Value,
) {
    let mut entry = crate::db::audit::NewAuditEntry::new(event, "info", message).metadata(metadata);
    entry.user_id = auth.map(|axum::Extension(a)| a.user_id);
    state.audit_event(entry);
}
