//! Team executor — LLM-directed dynamic agent assignment.
//!
//! Unlike swarms (static topology), teams use a coordinator LLM to decide
//! which agents should handle which parts of a task. The coordinator sees
//! member descriptions and dynamically assigns work.

use serde::{Deserialize, Serialize};
use sqlx::PgPool;

use crate::db::agents::{self, TeamRow, TeamRunRow};
use crate::orchestration::delegation::{AgentDelegate, RunAgents, json_object};
use crate::orchestration::swarm::share;

/// Who coordinates a team that names nobody: an agent without a profile.
const DEFAULT_COORDINATOR: &str = "coordinator";

/// A team member definition.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamMember {
    pub role: String,
    pub profile_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// Team executor.
pub struct TeamExecutor<D: AgentDelegate> {
    delegate: D,
    pool: PgPool,
}

impl<D: AgentDelegate> TeamExecutor<D> {
    pub fn new(delegate: D, pool: PgPool) -> Self {
        Self { delegate, pool }
    }

    /// Execute a team run that is on record, and record how it ended. The run
    /// does not keep the `context` it was asked for with.
    pub async fn execute(&self, run: &TeamRunRow, team: &TeamRow, context: Option<&str>) {
        let workers = RunAgents::new(&self.delegate, &self.pool, &run.id, "team");
        let ended = match agents::start_team_run(&self.pool, &run.id).await {
            Ok(true) => self.run(&workers, run, team, context).await,
            Ok(false) => return,
            Err(e) => Err(e.to_string()),
        };
        if let Err(error) = &ended {
            tracing::warn!(run_id = %run.id, error, "team run failed");
        }
        let (prompt, completion) = workers.tokens_used();
        if let Err(e) = agents::finish_team_run(
            &self.pool,
            &run.id,
            &ended,
            prompt.saturating_add(completion),
        )
        .await
        {
            tracing::error!(run_id = %run.id, error = %e, "could not record how a team run ended");
        }
    }

    /// 1. Coordinator LLM decides which members to assign
    /// 2. Assigned members execute in parallel
    /// 3. If multiple results, coordinator synthesizes
    async fn run(
        &self,
        workers: &RunAgents<'_, D>,
        run: &TeamRunRow,
        team: &TeamRow,
        context: Option<&str>,
    ) -> Result<String, String> {
        let members = Vec::<TeamMember>::deserialize(&team.members)
            .map_err(|e| format!("the members of the team cannot be read: {e}"))?;
        if members.is_empty() {
            return Err("the team has no members".into());
        }
        let coordinator = team
            .coordinator_profile_name
            .as_deref()
            .unwrap_or(DEFAULT_COORDINATOR);

        let prompt = assignment_prompt(&members, &run.task, context);
        let answer = workers
            .ask(coordinator, &prompt, None, share(run.token_budget, 3))
            .await
            .result
            .map_err(|e| format!("the coordinator could not assign the task: {e}"))?;
        let (assigned, reasoning) = parse_assignment(&answer, &members);
        agents::assign_team_run(&self.pool, &run.id, &assigned, &reasoning)
            .await
            .map_err(|e| format!("could not record the assignment: {e}"))?;

        // What the coordinator did not need, for the members and the synthesis.
        let (prompt, completion) = workers.tokens_used();
        let left = run
            .token_budget
            .saturating_sub(prompt.saturating_add(completion));
        let parts = assigned.len() + usize::from(assigned.len() > 1);
        let budget = share(left, parts);
        let answers = futures::future::join_all(
            assigned
                .iter()
                .map(|profile| workers.ask(profile, &run.task, context, budget)),
        )
        .await;

        let mut results = Vec::new();
        let mut errors = Vec::new();
        for (profile, answer) in assigned.iter().zip(answers) {
            match answer.result {
                Ok(result) => results.push((profile, result)),
                Err(e) => errors.push(format!("{profile}: {e}")),
            }
        }
        if !errors.is_empty() {
            tracing::warn!(run_id = %run.id, errors = errors.join("; "), "team members failed");
        }
        if results.len() < 2 {
            return results
                .pop()
                .map(|(_, result)| result)
                .ok_or_else(|| format!("every member failed: {}", errors.join("; ")));
        }

        let mut prompt = format!(
            "You are a synthesis assistant. Combine the following results from different team \
             members into a single coherent response.\n\nTask: {}\n\nResults:\n",
            run.task
        );
        for (profile, result) in &results {
            prompt.push_str(&format!("--- {profile} ---\n{result}\n\n"));
        }
        prompt.push_str("Provide a unified, synthesized response:");
        workers
            .ask(coordinator, &prompt, None, budget)
            .await
            .result
            .map_err(|e| format!("the coordinator could not combine the results: {e}"))
    }
}

fn assignment_prompt(members: &[TeamMember], task: &str, context: Option<&str>) -> String {
    let mut prompt = String::from(
        "You are a team manager. Analyze the task and decide which team member(s) to assign.\n\n\
         Team members:\n",
    );
    for member in members {
        prompt.push_str(&format!(
            "- {} (profile: {})",
            member.role, member.profile_name
        ));
        if let Some(description) = member.description.as_deref().filter(|d| !d.is_empty()) {
            prompt.push_str(&format!(": {description}"));
        }
        prompt.push('\n');
    }
    prompt.push_str(&format!("\nTask: {task}\n"));
    if let Some(context) = context.filter(|c| !c.is_empty()) {
        prompt.push_str(&format!("\nContext: {context}\n"));
    }
    prompt.push_str(
        "\nRespond ONLY with JSON (no markdown, no explanation): \
         {\"assignTo\": [\"profileName1\", ...], \"reasoning\": \"...\"}",
    );
    prompt
}

/// Whom the coordinator gave the task to, each once, and why. It goes to the
/// first member when it named none, as in the TS gateway.
fn parse_assignment(answer: &str, members: &[TeamMember]) -> (Vec<String>, String) {
    let first = members.iter().take(1).map(|m| m.profile_name.clone());
    let Some(said) = json_object(answer) else {
        return (
            first.collect(),
            "Coordinator response could not be parsed; assigned first available member.".into(),
        );
    };
    let mut assigned: Vec<String> = Vec::new();
    for name in said
        .get("assignTo")
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(serde_json::Value::as_str)
    {
        if members.iter().any(|m| m.profile_name == name) && !assigned.iter().any(|a| a == name) {
            assigned.push(name.to_string());
        }
    }
    if assigned.is_empty() {
        assigned = first.collect();
    }
    let reasoning = said
        .get("reasoning")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default();
    (assigned, reasoning.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn assignment(answer: &str) -> (Vec<String>, String) {
        let members = ["researcher", "developer"].map(|name| TeamMember {
            role: name.to_uppercase(),
            profile_name: name.into(),
            description: None,
        });
        parse_assignment(answer, &members)
    }

    #[test]
    fn an_assignment_names_members_of_the_team_once() {
        let (assigned, reasoning) = assignment(
            r#"{"assignTo": ["developer", "hacker", "researcher", "developer"], "reasoning": "Both"}"#,
        );
        assert_eq!(assigned, ["developer", "researcher"]);
        assert_eq!(reasoning, "Both");
    }

    #[test]
    fn an_assignment_is_found_in_text() {
        let (assigned, reasoning) = assignment(
            "Here is my decision: {\"assignTo\": [\"developer\"], \"reasoning\": \"best fit\"} end",
        );
        assert_eq!(assigned, ["developer"]);
        assert_eq!(reasoning, "best fit");
    }

    #[test]
    fn the_first_member_gets_what_nobody_was_named_for() {
        for answer in [
            "not json at all",
            "} then {",
            "}{",
            "}",
            "{",
            "a } b { c",
            r#"{"assignTo": ["hacker"]}"#,
            r#"{"assignTo": "researcher"}"#,
        ] {
            assert_eq!(assignment(answer).0, ["researcher"], "{answer}");
        }
    }
}
