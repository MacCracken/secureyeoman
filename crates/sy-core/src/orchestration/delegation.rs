//! Agent delegation trait — shared interface for LLM task delegation.
//!
//! All orchestration patterns (workflow, swarm, council, team) delegate
//! tasks through this trait. The concrete implementation calls the LLM
//! provider (via Hoosh/Ifran/direct API).

use std::future::Future;
use std::sync::atomic::{AtomicI32, Ordering};
use std::time::Duration;

use crate::db::agents::{self, AgentProfileRow, DelegationOutcome, DelegationRow, NewDelegation};
use crate::db::marketplace::MarketplaceSkillRow;
use crate::orchestration::running;

/// Parameters for a single agent delegation.
#[derive(Debug, Clone)]
pub struct DelegationParams {
    /// Agent profile name or ID.
    pub profile: String,
    /// Task description.
    pub task: String,
    /// Additional context (prior results, conversation history, etc.).
    pub context: Option<String>,
    /// Maximum token budget for this delegation; `None` takes the profile's.
    pub max_token_budget: Option<u32>,
    /// Model override (bypasses profile default).
    pub model_override: Option<String>,
    /// The profile's system prompt and skills. [`PolicyGatedDelegate`] fills it
    /// in.
    pub system_prompt: Option<String>,
}

/// Result of a single agent delegation.
#[derive(Debug, Clone)]
pub struct DelegationResult {
    /// Delegation ID for tracking.
    pub id: String,
    /// The agent's response text.
    pub result: String,
    /// Tokens used (prompt + completion).
    pub tokens_used: u32,
    /// The part of `tokens_used` that was the prompt.
    pub prompt_tokens: u32,
    /// Whether the delegation completed successfully.
    pub success: bool,
    /// Error message if failed.
    pub error: Option<String>,
}

/// Error from a delegation operation.
#[derive(Debug, thiserror::Error)]
pub enum DelegationError {
    #[error("delegation failed: {0}")]
    Failed(String),
    #[error("profile not found: {0}")]
    ProfileNotFound(String),
    #[error("token budget exceeded")]
    BudgetExceeded,
    #[error("timeout after {0}ms")]
    Timeout(u64),
}

/// Agent delegation interface.
///
/// Concrete implementations wrap the LLM provider (Hoosh, Ifran, direct API).
/// The orchestration layer calls `delegate()` without knowing which provider
/// handles the request.
pub trait AgentDelegate: Send + Sync {
    /// Gives a delegate that calls a model the database, where the content
    /// guardrails are and the calls go on record. [`PolicyGatedDelegate`] does.
    fn attach(&mut self, _pool: &sqlx::PgPool) {}

    /// Delegate a task to an agent and wait for the result.
    fn delegate(
        &self,
        params: DelegationParams,
    ) -> impl Future<Output = Result<DelegationResult, DelegationError>> + Send;
}

/// Longest one delegation may run, in milliseconds (as in the TS gateway).
pub const MAX_TIMEOUT_MS: u32 = 600_000;
/// How long a delegation may run by default, and how many hand-offs deep it
/// may go (as in the TS gateway).
pub const DEFAULT_TIMEOUT_MS: i32 = 300_000;
pub const DEFAULT_MAX_DEPTH: i32 = 3;

/// How many agents may work at once on this server (as in the TS gateway),
/// not counting the agent steps of workflows.
pub const MAX_CONCURRENT: usize = 5;
/// One is held for every agent at work: a delegation asked for by a user is
/// refused without, the agents of a swarm, council or team wait for theirs.
pub static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(MAX_CONCURRENT);

/// Names the orchestrators and the workflow templates use for "any agent".
/// Without a profile of that name they run as a plain agent; any other name
/// must be a profile.
const GENERIC_AGENTS: [&str; 4] = ["default", "assistant", "facilitator", "coordinator"];

fn is_generic(name: &str) -> bool {
    GENERIC_AGENTS.iter().any(|g| g.eq_ignore_ascii_case(name))
}

/// The way to a delegate, as TS `SubAgentManager.delegate`: the security
/// policy's `allowSubAgents` kill switch, checked at every delegation (turning
/// it off also stops runs in progress at their next agent call), then the
/// agent profile, whose prompt, model and budget the delegate gets.
pub struct PolicyGatedDelegate<D> {
    inner: D,
    pool: sqlx::PgPool,
}

impl<D: AgentDelegate> PolicyGatedDelegate<D> {
    pub fn new(mut inner: D, pool: sqlx::PgPool) -> Self {
        inner.attach(&pool);
        Self { inner, pool }
    }
}

/// Most characters of skill instructions one agent gets.
const MAX_SKILL_CHARS: usize = 64_000;

/// The skills given to a profile, as part of its prompt. Whoever gave them
/// decided that the agent needs them, so all are spelled out; those beyond
/// [`MAX_SKILL_CHARS`] are only described.
fn skills_section(skills: &[MarketplaceSkillRow]) -> String {
    let mut text = String::from(
        "## Skills\nYou have the following skills. Follow the instructions of those the task \
         calls for.",
    );
    let mut left = MAX_SKILL_CHARS;
    for skill in skills {
        text.push_str(&format!("\n\n### {}", skill.name));
        if let Some(description) = skill.description.as_deref().filter(|d| !d.is_empty()) {
            text.push_str(&format!("\n{description}"));
        }
        if !skill.use_when.is_empty() {
            text.push_str(&format!("\nUse when: {}", skill.use_when));
        }
        if !skill.do_not_use_when.is_empty() {
            text.push_str(&format!("\nDon't use when: {}", skill.do_not_use_when));
        }
        let instructions = skill.instructions.as_deref().unwrap_or("");
        let length = instructions.chars().count();
        if instructions.is_empty() || length > left {
            continue;
        }
        left -= length;
        text.push_str(&format!("\n\n{instructions}"));
        if !skill.success_criteria.is_empty() {
            text.push_str(&format!("\n\nSuccess criteria: {}", skill.success_criteria));
        }
    }
    text
}

/// Complete `params` from the profile they name.
fn apply_profile(
    params: &mut DelegationParams,
    profile: AgentProfileRow,
    skills: &[MarketplaceSkillRow],
) -> Result<(), DelegationError> {
    if profile.r#type != "llm" {
        return Err(DelegationError::Failed(format!(
            "agent profile '{}' is of type '{}', which this server cannot run yet",
            profile.name, profile.r#type
        )));
    }
    let limit = u32::try_from(profile.max_token_budget).unwrap_or(0);
    params.max_token_budget = Some(params.max_token_budget.map_or(limit, |b| b.min(limit)));
    params.model_override = params.model_override.take().or(profile.default_model);
    params.system_prompt = Some(if skills.is_empty() {
        profile.system_prompt
    } else {
        format!("{}\n\n{}", profile.system_prompt, skills_section(skills))
    });
    Ok(())
}

impl<D: AgentDelegate> AgentDelegate for PolicyGatedDelegate<D> {
    async fn delegate(
        &self,
        mut params: DelegationParams,
    ) -> Result<DelegationResult, DelegationError> {
        if !crate::db::security::policy_allows(&self.pool, "allowSubAgents").await {
            return Err(DelegationError::Failed(
                "Sub-agent delegation is disabled by security policy (allowSubAgents)".into(),
            ));
        }
        let unreadable = |e: sqlx::Error| {
            DelegationError::Failed(format!(
                "could not load agent profile '{}': {e}",
                params.profile
            ))
        };
        match agents::find_profile(&self.pool, &params.profile)
            .await
            .map_err(unreadable)?
        {
            Some(profile) => {
                let skills = agents::profile_skills(&self.pool, &profile.id)
                    .await
                    .map_err(unreadable)?;
                apply_profile(&mut params, profile, &skills)?;
            }
            None if is_generic(&params.profile) => {}
            None => return Err(DelegationError::ProfileNotFound(params.profile)),
        }
        self.inner.delegate(params).await
    }
}

/// Put a delegation on record, run it, record how it ended and return it. It
/// can be cancelled from the moment it is on record.
pub async fn run_recorded<D: AgentDelegate>(
    delegate: &D,
    pool: &sqlx::PgPool,
    new: &NewDelegation<'_>,
) -> Result<Option<DelegationRow>, sqlx::Error> {
    let id = uuid::Uuid::now_v7().to_string();
    let run = async {
        let row = agents::create_delegation(pool, &id, new).await?;
        let limit_ms = u64::try_from(row.timeout_ms).unwrap_or(0);
        let ended = with_timeout(
            limit_ms,
            delegate.delegate(DelegationParams {
                profile: row.profile_id,
                task: row.task,
                context: row.context,
                max_token_budget: u32::try_from(row.token_budget).ok(),
                model_override: None,
                system_prompt: None,
            }),
        )
        .await;
        let outcome = match ended {
            Ok(done) => DelegationOutcome {
                status: "completed",
                tokens_prompt: tokens(done.prompt_tokens),
                tokens_completion: tokens(done.tokens_used.saturating_sub(done.prompt_tokens)),
                result: Some(done.result),
                error: None,
            },
            Err(e) => DelegationOutcome {
                status: match e {
                    DelegationError::Timeout(_) => "timeout",
                    _ => "failed",
                },
                result: None,
                error: Some(e.to_string()),
                tokens_prompt: 0,
                tokens_completion: 0,
            },
        };
        agents::finish_delegation(pool, &id, &outcome).await
    };
    match running::supervise(pool, &id, run).await {
        Some(ended) => ended,
        // On record as over already.
        None => agents::get_delegation(pool, &id).await,
    }
}

async fn with_timeout<T>(
    limit_ms: u64,
    work: impl Future<Output = Result<T, DelegationError>>,
) -> Result<T, DelegationError> {
    tokio::time::timeout(Duration::from_millis(limit_ms), work)
        .await
        .unwrap_or(Err(DelegationError::Timeout(limit_ms)))
}

/// The agents of a swarm, council or team run. Each waits for its turn (see
/// [`SLOTS`]) and is on record as a delegation of the run.
pub struct RunAgents<'a, D> {
    delegate: &'a D,
    pool: &'a sqlx::PgPool,
    run_id: &'a str,
    kind: &'static str,
    tokens_prompt: AtomicI32,
    tokens_completion: AtomicI32,
}

/// How an agent of a run did.
pub struct AgentAnswer {
    /// `None` when it did not get as far as a delegation.
    pub delegation_id: Option<String>,
    /// What it said, or why it failed.
    pub result: Result<String, String>,
}

impl AgentAnswer {
    fn failed(error: impl std::fmt::Display) -> Self {
        Self {
            delegation_id: None,
            result: Err(error.to_string()),
        }
    }
}

impl<'a, D: AgentDelegate> RunAgents<'a, D> {
    /// `kind` is what the run is: `swarm`, `council` or `team`.
    pub fn new(
        delegate: &'a D,
        pool: &'a sqlx::PgPool,
        run_id: &'a str,
        kind: &'static str,
    ) -> Self {
        Self {
            delegate,
            pool,
            run_id,
            kind,
            tokens_prompt: AtomicI32::new(0),
            tokens_completion: AtomicI32::new(0),
        }
    }

    /// What the agents used so far, for prompts and for answers.
    pub fn tokens_used(&self) -> (i32, i32) {
        (
            self.tokens_prompt.load(Ordering::Relaxed),
            self.tokens_completion.load(Ordering::Relaxed),
        )
    }

    fn count(&self, prompt: i32, completion: i32) {
        self.tokens_prompt.fetch_add(prompt, Ordering::Relaxed);
        self.tokens_completion
            .fetch_add(completion, Ordering::Relaxed);
    }

    pub async fn ask(
        &self,
        profile: &str,
        task: &str,
        context: Option<&str>,
        token_budget: i32,
    ) -> AgentAnswer {
        let _slot = match SLOTS.acquire().await {
            Ok(slot) => slot,
            Err(e) => return AgentAnswer::failed(e),
        };
        let found = match agents::find_profile(self.pool, profile).await {
            Ok(Some(found)) => found,
            // Without a profile there is nothing to put on record.
            Ok(None) if is_generic(profile) => {
                return self.ask_generic(profile, task, context, token_budget).await;
            }
            Ok(None) => {
                return AgentAnswer::failed(DelegationError::ProfileNotFound(profile.into()));
            }
            Err(e) => {
                return AgentAnswer::failed(format!(
                    "could not load agent profile '{profile}': {e}"
                ));
            }
        };
        let new = NewDelegation {
            profile_id: &found.id,
            task,
            context,
            max_depth: DEFAULT_MAX_DEPTH,
            token_budget: token_budget.clamp(1, found.max_token_budget.max(1)),
            timeout_ms: DEFAULT_TIMEOUT_MS,
            initiated_by: self.kind,
            correlation_id: Some(self.run_id),
        };
        match run_recorded(self.delegate, self.pool, &new).await {
            Ok(Some(done)) => {
                self.count(done.tokens_used_prompt, done.tokens_used_completion);
                AgentAnswer {
                    result: match done.result {
                        Some(result) if done.status == "completed" => Ok(result),
                        _ => Err(done.error.unwrap_or(done.status)),
                    },
                    delegation_id: Some(done.id),
                }
            }
            Ok(None) => AgentAnswer::failed("the delegation is no longer on record"),
            Err(e) => AgentAnswer::failed(format!("could not record the delegation: {e}")),
        }
    }

    async fn ask_generic(
        &self,
        name: &str,
        task: &str,
        context: Option<&str>,
        token_budget: i32,
    ) -> AgentAnswer {
        let params = DelegationParams {
            profile: name.to_string(),
            task: task.to_string(),
            context: context.map(str::to_string),
            max_token_budget: Some(token_budget.max(1).unsigned_abs()),
            model_override: None,
            system_prompt: None,
        };
        let limit_ms = u64::from(DEFAULT_TIMEOUT_MS.unsigned_abs());
        match with_timeout(limit_ms, self.delegate.delegate(params)).await {
            Ok(done) => {
                self.count(
                    tokens(done.prompt_tokens),
                    tokens(done.tokens_used.saturating_sub(done.prompt_tokens)),
                );
                AgentAnswer {
                    delegation_id: None,
                    result: Ok(done.result),
                }
            }
            Err(e) => AgentAnswer::failed(e),
        }
    }
}

/// The JSON object a model was asked for, also when it wrote something around
/// it.
pub fn json_object(answer: &str) -> Option<serde_json::Map<String, serde_json::Value>> {
    // A reply with a `}` before its first `{` has no such slice.
    let object = answer.get(answer.find('{')?..=answer.rfind('}')?)?;
    serde_json::from_str(object).ok()
}

/// A token count as its column holds it.
fn tokens(count: u32) -> i32 {
    i32::try_from(count).unwrap_or(i32::MAX)
}

/// A no-op delegate for testing — returns the task as the result.
pub struct EchoDelegate;

impl AgentDelegate for EchoDelegate {
    async fn delegate(
        &self,
        params: DelegationParams,
    ) -> Result<DelegationResult, DelegationError> {
        Ok(DelegationResult {
            id: uuid::Uuid::now_v7().to_string(),
            result: format!("[{}] {}", params.profile, params.task),
            tokens_used: 0,
            prompt_tokens: 0,
            success: true,
            error: None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn echo_delegate_returns_task() {
        let delegate = EchoDelegate;
        let result = delegate
            .delegate(DelegationParams {
                profile: "researcher".into(),
                task: "Find information about X".into(),
                context: None,
                max_token_budget: Some(1000),
                model_override: None,
                system_prompt: None,
            })
            .await
            .unwrap();
        assert!(result.result.contains("Find information"));
        assert!(result.success);
    }
}
