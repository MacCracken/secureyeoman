//! Swarm executor — multi-agent orchestration with strategy patterns.
//!
//! Three strategies:
//! - **Sequential**: agents execute in order, each seeing prior results
//! - **Parallel**: all agents execute concurrently, coordinator synthesizes
//! - **Dynamic**: coordinator LLM decides decomposition and delegation

use serde::{Deserialize, Serialize};
use sqlx::PgPool;

use crate::db::agents::{self, SwarmRunRow, SwarmTemplateRow};
use crate::orchestration::delegation::{AgentDelegate, RunAgents};

/// Who works a dynamic swarm without a coordinator (as in the TS gateway).
const DEFAULT_COORDINATOR: &str = "researcher";

/// A role of a swarm template.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmRole {
    pub role: String,
    pub profile_name: String,
    #[serde(default)]
    pub description: String,
}

/// Swarm executor — runs multi-agent orchestration.
pub struct SwarmExecutor<D: AgentDelegate> {
    delegate: D,
    pool: PgPool,
}

/// One agent's part in a run.
struct Part<'a> {
    role: &'a str,
    profile: &'a str,
    seq_order: usize,
    context: Option<&'a str>,
    token_budget: i32,
}

impl<D: AgentDelegate> SwarmExecutor<D> {
    pub fn new(delegate: D, pool: PgPool) -> Self {
        Self { delegate, pool }
    }

    /// Execute a swarm run that is on record, and record how it ended.
    pub async fn execute(&self, run: &SwarmRunRow, template: &SwarmTemplateRow) {
        let workers = RunAgents::new(&self.delegate, &self.pool, &run.id, "swarm");
        let ended = match agents::start_swarm_run(&self.pool, &run.id).await {
            Ok(true) => self.run(&workers, run, template).await,
            // Cancelled before it began.
            Ok(false) => return,
            Err(e) => Err(e.to_string()),
        };
        if let Err(error) = &ended {
            tracing::warn!(run_id = %run.id, error, "swarm run failed");
        }
        if let Err(e) =
            agents::finish_swarm_run(&self.pool, &run.id, &ended, workers.tokens_used()).await
        {
            tracing::error!(run_id = %run.id, error = %e, "could not record how a swarm run ended");
        }
    }

    async fn run(
        &self,
        workers: &RunAgents<'_, D>,
        run: &SwarmRunRow,
        template: &SwarmTemplateRow,
    ) -> Result<String, String> {
        let roles = Vec::<SwarmRole>::deserialize(&template.roles)
            .map_err(|e| format!("the roles of the template cannot be read: {e}"))?;
        match template.strategy.as_str() {
            "dynamic" => {
                let part = Part {
                    role: "coordinator",
                    profile: template
                        .coordinator_profile
                        .as_deref()
                        .unwrap_or(DEFAULT_COORDINATOR),
                    seq_order: 0,
                    context: run.context.as_deref(),
                    token_budget: run.token_budget,
                };
                self.work(workers, run, part).await
            }
            _ if roles.is_empty() => Err("the template has no roles".into()),
            "sequential" => self.run_sequential(workers, run, &roles).await,
            "parallel" => {
                let coordinator = template.coordinator_profile.as_deref();
                self.run_parallel(workers, run, &roles, coordinator).await
            }
            other => Err(format!("unknown swarm strategy '{other}'")),
        }
    }

    /// Have one agent do its part, on record as a member of the run.
    async fn work(
        &self,
        workers: &RunAgents<'_, D>,
        run: &SwarmRunRow,
        part: Part<'_>,
    ) -> Result<String, String> {
        let seq_order = i32::try_from(part.seq_order).unwrap_or(i32::MAX);
        let member =
            agents::start_swarm_member(&self.pool, &run.id, part.role, part.profile, seq_order)
                .await
                .map_err(|e| format!("could not record member '{}': {e}", part.role))?;
        let answer = workers
            .ask(part.profile, &run.task, part.context, part.token_budget)
            .await;
        if let Err(e) = agents::finish_swarm_member(
            &self.pool,
            &member,
            &answer.result,
            answer.delegation_id.as_deref(),
        )
        .await
        {
            tracing::warn!(run_id = %run.id, error = %e, "could not record how a swarm member did");
        }
        answer.result.map_err(|e| format!("{}: {e}", part.role))
    }

    /// Sequential: each agent executes in order and sees what the ones before
    /// it made. The run ends with the first that fails: the others would work
    /// on an error message.
    async fn run_sequential(
        &self,
        workers: &RunAgents<'_, D>,
        run: &SwarmRunRow,
        roles: &[SwarmRole],
    ) -> Result<String, String> {
        let token_budget = share(run.token_budget, roles.len());
        let mut context = run.context.clone().unwrap_or_default();
        let mut last = String::new();
        for (seq_order, role) in roles.iter().enumerate() {
            let part = Part {
                role: &role.role,
                profile: &role.profile_name,
                seq_order,
                context: Some(&context),
                token_budget,
            };
            last = self.work(workers, run, part).await?;
            if !context.is_empty() {
                context.push_str("\n\n");
            }
            context.push_str(&format!("[{} result]:\n{last}", role.role));
        }
        Ok(last)
    }

    /// Parallel: all agents execute concurrently, the coordinator synthesizes.
    /// One that fails is noted in what the others made.
    async fn run_parallel(
        &self,
        workers: &RunAgents<'_, D>,
        run: &SwarmRunRow,
        roles: &[SwarmRole],
        coordinator: Option<&str>,
    ) -> Result<String, String> {
        let token_budget = share(
            run.token_budget,
            roles.len() + usize::from(coordinator.is_some()),
        );
        let work = roles.iter().enumerate().map(|(seq_order, role)| {
            let part = Part {
                role: &role.role,
                profile: &role.profile_name,
                seq_order,
                context: run.context.as_deref(),
                token_budget,
            };
            self.work(workers, run, part)
        });
        let results = futures::future::join_all(work).await;
        if results.iter().all(Result::is_err) {
            let errors: Vec<String> = results.into_iter().filter_map(Result::err).collect();
            return Err(format!("every member failed: {}", errors.join("; ")));
        }
        let combined = roles
            .iter()
            .zip(&results)
            .map(|(role, result)| match result {
                Ok(text) => format!("[{} result]:\n{text}", role.role),
                Err(e) => format!("[{} result]:\nError: {e}", role.role),
            })
            .collect::<Vec<_>>()
            .join("\n\n");
        let Some(coordinator) = coordinator else {
            return Ok(combined);
        };
        let part = Part {
            role: "coordinator",
            profile: coordinator,
            seq_order: roles.len(),
            context: Some(&combined),
            token_budget,
        };
        // Without its synthesis the members' work is still there.
        Ok(self.work(workers, run, part).await.unwrap_or(combined))
    }
}

/// An equal share of a run's budget.
pub(super) fn share(token_budget: i32, parts: usize) -> i32 {
    token_budget / i32::try_from(parts.max(1)).unwrap_or(i32::MAX)
}
