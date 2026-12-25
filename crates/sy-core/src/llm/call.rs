//! What every call of a model goes through, whoever makes it: the content
//! guardrails on the way out and on the way back, then the books.

use std::time::{Duration, Instant};

use serde_json::Value;
use sqlx::PgPool;

use super::guardrail::{Blocked, Filter, Found, Guardrails};
use super::usage::{self, Usage};
use super::{LlmError, Target};
use crate::db::audit::NewAuditEntry;
use crate::db::soul::PersonalityRow;
use crate::state::AppState;

/// Who calls.
#[derive(Clone)]
pub struct Caller {
    pool: Option<PgPool>,
    /// For the audit log.
    state: Option<AppState>,
    source: &'static str,
    personality_id: Option<String>,
    /// The personality's own guardrails.
    guardrails: Value,
}

impl Caller {
    pub fn new(
        state: &AppState,
        source: &'static str,
        personality: Option<&PersonalityRow>,
    ) -> Self {
        Self {
            pool: state.db().cloned(),
            state: Some(state.clone()),
            source,
            personality_id: personality.map(|p| p.id.clone()),
            guardrails: personality.map_or(Value::Null, |p| p.body["contentGuardrails"].clone()),
        }
    }

    /// An agent. Its delegate has no way to the audit log, so what the
    /// guardrails find is in the server's log only.
    pub fn agent(pool: PgPool) -> Self {
        Self {
            pool: Some(pool),
            state: None,
            source: "agent",
            personality_id: None,
            guardrails: Value::Null,
        }
    }

    fn report(&self, part: &str, found: &Found) {
        if found.is_empty() {
            return;
        }
        let mut metadata = found.describe();
        metadata["source"] = self.source.into();
        metadata["part"] = part.into();
        metadata["personalityId"] = self.personality_id.clone().into();
        let level = if found.blocked() { "warn" } else { "info" };
        match &self.state {
            Some(state) => state.audit_event(
                NewAuditEntry::new(
                    "content_guardrail_sync",
                    level,
                    &format!("Content guardrails: findings in a {part}"),
                )
                .metadata(metadata),
            ),
            None => tracing::warn!(%metadata, "content guardrail findings"),
        }
    }
}

/// A call that may be made; it ends as answered or failed.
pub struct Call {
    caller: Caller,
    provider: &'static str,
    model: String,
    rules: Guardrails,
    started: Instant,
}

impl Call {
    /// Check the messages, and change them where the guardrails say so.
    pub async fn begin(
        caller: Caller,
        target: &Target,
        messages: &mut [Value],
    ) -> Result<Self, LlmError> {
        let rules = match &caller.pool {
            Some(pool) => Guardrails::load(pool, &caller.guardrails).await?,
            None => Guardrails::default(),
        };
        let mut found = Found::default();
        let checked = rules.check_prompt(messages, &mut found);
        caller.report("prompt", &found);
        checked.map_err(|Blocked| LlmError::BlockedPrompt)?;
        Ok(Self {
            caller,
            provider: target.provider.id,
            model: target.model.clone(),
            rules,
            started: Instant::now(),
        })
    }

    pub fn filter(&self) -> Filter {
        Filter::new(self.rules.clone())
    }

    /// The reply is over: `model` is the one that wrote it.
    pub fn answered(self, model: &str, usage: &Usage, found: &Found) {
        self.caller.report("reply", found);
        let latency: Duration = self.started.elapsed();
        if let Some(pool) = self.caller.pool {
            let call = usage::Ended {
                provider: self.provider,
                asked: self.model,
                answered: model.to_string(),
                personality_id: self.caller.personality_id,
                latency,
            };
            usage::record(pool, call, usage);
        }
    }

    pub fn failed(self) {
        if let Some(pool) = self.caller.pool {
            usage::record_failure(pool, self.provider, self.model);
        }
    }

    /// End with an answer in one piece, as the provider sent it: check and
    /// change its text; returns what it used.
    pub fn answered_with(self, answer: &mut Value) -> Result<Usage, LlmError> {
        let mut usage = Usage::default();
        usage.note(&answer["usage"]);
        let model = answer["model"].as_str().filter(|m| !m.is_empty());
        let model = model.unwrap_or(&self.model).to_string();
        let mut found = Found::default();
        let checked = self.rules.check_answer(answer, &mut found);
        self.answered(&model, &usage, &found);
        checked.map_err(|Blocked| LlmError::BlockedReply)?;
        Ok(usage)
    }
}
