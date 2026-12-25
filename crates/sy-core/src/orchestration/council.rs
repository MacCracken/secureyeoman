//! Council executor — multi-round deliberation with voting strategies.
//!
//! Models group decision-making:
//! 1. Each member submits a position on the topic
//! 2. Members see prior positions and can rebut/agree/disagree
//! 3. Continues for N rounds or until consensus
//! 4. Facilitator synthesizes final decision using the chosen voting strategy

use std::fmt::Write;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::PgPool;

use crate::db::agents::{
    self, CouncilDecision, CouncilPositionRow, CouncilRunRow, CouncilTemplateRow,
};
use crate::orchestration::delegation::{AgentDelegate, RunAgents, json_object};
use crate::orchestration::swarm::share;

/// Most rounds a council may deliberate: each is an agent call per member.
pub const MAX_ROUNDS: i32 = 10;

/// A member of a council template.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CouncilMember {
    pub role: String,
    pub profile_name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_weight")]
    pub weight: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub perspective: Option<String>,
}

fn default_weight() -> f64 {
    1.0
}

/// Council executor.
pub struct CouncilExecutor<D: AgentDelegate> {
    delegate: D,
    pool: PgPool,
}

impl<D: AgentDelegate> CouncilExecutor<D> {
    pub fn new(delegate: D, pool: PgPool) -> Self {
        Self { delegate, pool }
    }

    /// Execute a council run that is on record, and record how it ended.
    pub async fn execute(&self, run: &CouncilRunRow, template: &CouncilTemplateRow) {
        let workers = RunAgents::new(&self.delegate, &self.pool, &run.id, "council");
        let ended = match agents::start_council_run(&self.pool, &run.id).await {
            Ok(true) => self.run(&workers, run, template).await,
            // Cancelled before it began.
            Ok(false) => return,
            Err(e) => Err(e.to_string()),
        };
        if let Err(error) = &ended {
            tracing::warn!(run_id = %run.id, error, "council run failed");
        }
        let (prompt, completion) = workers.tokens_used();
        if let Err(e) = agents::finish_council_run(
            &self.pool,
            &run.id,
            &ended,
            prompt.saturating_add(completion),
        )
        .await
        {
            tracing::error!(run_id = %run.id, error = %e, "could not record how a council run ended");
        }
    }

    async fn run(
        &self,
        workers: &RunAgents<'_, D>,
        run: &CouncilRunRow,
        template: &CouncilTemplateRow,
    ) -> Result<CouncilDecision, String> {
        let members = Vec::<CouncilMember>::deserialize(&template.members)
            .map_err(|e| format!("the members of the template cannot be read: {e}"))?;
        if members.is_empty() {
            return Err("the template has no members".into());
        }
        let max_rounds = match template.deliberation_strategy.as_str() {
            "single_pass" => 1,
            _ => run.max_rounds.clamp(1, MAX_ROUNDS),
        };
        // Every member in every round, and the facilitator twice.
        let calls = members.len() * usize::try_from(max_rounds).unwrap_or(1) + 2;
        let budget = share(run.token_budget, calls);

        let mut positions: Vec<CouncilPositionRow> = Vec::new();
        for round in 1..=max_rounds {
            let said = self
                .run_round(workers, run, &members, round, &positions, budget)
                .await?;
            positions.extend(said);
            if template.deliberation_strategy == "until_consensus"
                && round < max_rounds
                && self
                    .has_converged(workers, run, template, in_round(&positions, round), budget)
                    .await
            {
                break;
            }
        }

        let answer = workers
            .ask(
                &template.facilitator_profile,
                &synthesis_prompt(run, template, &members, &positions),
                None,
                budget,
            )
            .await;
        answer
            .result
            .map(parse_decision)
            .map_err(|e| format!("the facilitator could not come to a decision: {e}"))
    }

    /// Ask every member for a position, and put what they say on record.
    async fn run_round(
        &self,
        workers: &RunAgents<'_, D>,
        run: &CouncilRunRow,
        members: &[CouncilMember],
        round: i32,
        positions: &[CouncilPositionRow],
        budget: i32,
    ) -> Result<Vec<CouncilPositionRow>, String> {
        let answers = futures::future::join_all(members.iter().map(|member| async move {
            let prompt = member_prompt(member, run, round, in_round(positions, round - 1));
            workers
                .ask(&member.profile_name, &prompt, None, budget)
                .await
                .result
        }))
        .await;
        let all_failed = answers.iter().all(Result::is_err);
        let first_error = answers.iter().find_map(|a| a.as_ref().err()).cloned();
        let said: Vec<_> = members
            .iter()
            .zip(answers)
            .map(|(member, answer)| parse_position(member, &run.id, round, answer))
            .collect();
        agents::finish_council_round(&self.pool, &run.id, round, &said)
            .await
            .map_err(|e| format!("could not record round {round}: {e}"))?;
        match first_error {
            Some(e) if all_failed => Err(format!("no member answered in round {round}: {e}")),
            _ => Ok(said),
        }
    }

    /// Whether the members agree by now. When the facilitator cannot tell, the
    /// deliberation goes on.
    async fn has_converged(
        &self,
        workers: &RunAgents<'_, D>,
        run: &CouncilRunRow,
        template: &CouncilTemplateRow,
        positions: impl Iterator<Item = &CouncilPositionRow>,
        budget: i32,
    ) -> bool {
        let mut prompt = format!(
            "You are a facilitator reviewing council deliberation positions on the topic: \"{}\"\n\n\
             Current positions:\n",
            run.topic
        );
        for position in positions {
            write_position(&mut prompt, position);
        }
        prompt.push_str(
            "\nHave the members converged on a shared position? Respond ONLY with JSON:\n\
             { \"converged\": true/false, \"reasoning\": \"...\" }",
        );
        let answer = workers
            .ask(&template.facilitator_profile, &prompt, None, budget)
            .await;
        match answer.result {
            Ok(text) => json_object(&text)
                .and_then(|answer| answer.get("converged")?.as_bool())
                .unwrap_or(false),
            Err(e) => {
                tracing::warn!(run_id = %run.id, error = %e, "council convergence check failed");
                false
            }
        }
    }
}

fn in_round(
    positions: &[CouncilPositionRow],
    round: i32,
) -> impl Iterator<Item = &CouncilPositionRow> {
    positions.iter().filter(move |p| p.round == round)
}

fn list(value: &Value) -> String {
    let items: Vec<&str> = value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    items.join("; ")
}

/// A position as the others and the facilitator read it.
fn write_position(prompt: &mut String, p: &CouncilPositionRow) {
    // Writing to a string cannot fail.
    let _ = writeln!(
        prompt,
        "[{}] (confidence: {}): {}",
        p.member_role, p.confidence, p.position
    );
    for (label, points) in [
        ("Key points", &p.key_points),
        ("Agrees with", &p.agreements),
        ("Disagrees with", &p.disagreements),
    ] {
        let points = list(points);
        if !points.is_empty() {
            let _ = writeln!(prompt, "  {label}: {points}");
        }
    }
}

fn member_prompt<'a>(
    member: &CouncilMember,
    run: &CouncilRunRow,
    round: i32,
    previous: impl Iterator<Item = &'a CouncilPositionRow>,
) -> String {
    let mut prompt = format!(
        "You are serving as {} on a council deliberating the following topic.\n",
        member.role
    );
    if !member.description.is_empty() {
        let _ = writeln!(prompt, "Your part: {}", member.description);
    }
    if let Some(perspective) = member.perspective.as_deref().filter(|p| !p.is_empty()) {
        let _ = writeln!(prompt, "Your perspective: {perspective}");
    }
    let _ = writeln!(prompt, "Topic: {}", run.topic);
    if let Some(context) = run.context.as_deref().filter(|c| !c.is_empty()) {
        let _ = writeln!(prompt, "Context: {context}");
    }
    if round == 1 {
        prompt.push_str(
            "\nProvide your position as JSON:\n\
             { \"position\": \"...\", \"confidence\": 0.0-1.0, \"keyPoints\": [\"...\"] }",
        );
        return prompt;
    }
    let _ = writeln!(
        prompt,
        "\nThis is deliberation round {round}.\nPositions from the previous round:"
    );
    for position in previous {
        write_position(&mut prompt, position);
    }
    prompt.push_str(
        "\nRevise or maintain your stance. Respond as JSON:\n\
         { \"position\": \"...\", \"confidence\": 0.0-1.0, \"keyPoints\": [\"...\"], \
         \"agreements\": [\"...\"], \"disagreements\": [\"...\"] }",
    );
    prompt
}

fn synthesis_prompt(
    run: &CouncilRunRow,
    template: &CouncilTemplateRow,
    members: &[CouncilMember],
    positions: &[CouncilPositionRow],
) -> String {
    let mut prompt = format!(
        "You are the facilitator of a council that has deliberated on the following topic.\n\
         Topic: \"{}\"\nVoting strategy: {}\n",
        run.topic, template.voting_strategy
    );
    if template.voting_strategy == "weighted" {
        for member in members {
            let _ = writeln!(prompt, "Weight of {}: {}", member.role, member.weight);
        }
    }
    prompt.push_str("\nFull deliberation history:\n");
    let mut round = 0;
    for position in positions {
        if position.round != round {
            round = position.round;
            let _ = writeln!(prompt, "--- Round {round} ---");
        }
        write_position(&mut prompt, position);
    }
    prompt.push_str(
        "\nSynthesize a final decision. Respond ONLY with JSON:\n\
         {\n  \"decision\": \"The final decision or recommendation...\",\n  \
         \"consensus\": \"full\" | \"majority\" | \"split\",\n  \
         \"dissents\": [\"Any minority positions...\"],\n  \
         \"reasoning\": \"How this decision was reached...\",\n  \
         \"confidence\": 0.0-1.0\n}",
    );
    prompt
}

/// A JSON string as it is, anything else as JSON.
fn text(value: &Value) -> String {
    value
        .as_str()
        .map_or_else(|| value.to_string(), str::to_string)
}

fn texts(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(text)
        .collect()
}

fn confidence(value: Option<&Value>) -> f64 {
    value.and_then(Value::as_f64).unwrap_or(0.5).clamp(0.0, 1.0)
}

/// What a member said in a round. An answer that is not the JSON it was asked
/// for is its position as it stands.
fn parse_position(
    member: &CouncilMember,
    run_id: &str,
    round: i32,
    answer: Result<String, String>,
) -> CouncilPositionRow {
    let (answer, fallback_confidence) = match answer {
        Ok(answer) => (answer, 0.5),
        Err(e) => (format!("Error: {e}"), 0.0),
    };
    let said = json_object(&answer)
        .filter(|_| fallback_confidence > 0.0)
        .unwrap_or_default();
    CouncilPositionRow {
        id: uuid::Uuid::now_v7().to_string(),
        council_run_id: run_id.to_string(),
        member_role: member.role.clone(),
        profile_name: member.profile_name.clone(),
        round,
        position: said.get("position").map_or(answer, text),
        confidence: if said.is_empty() {
            fallback_confidence
        } else {
            confidence(said.get("confidence"))
        },
        key_points: texts(said.get("keyPoints")).into(),
        agreements: texts(said.get("agreements")).into(),
        disagreements: texts(said.get("disagreements")).into(),
        created_at: chrono::Utc::now().timestamp_millis(),
    }
}

/// The facilitator's decision. Free text is the decision as it stands, and
/// says nothing about how far the members agree.
fn parse_decision(answer: String) -> CouncilDecision {
    let Some(said) = json_object(&answer) else {
        return CouncilDecision {
            decision: answer,
            consensus: "split",
            dissents: Vec::new(),
            reasoning: "Could not parse structured synthesis".into(),
            confidence: 0.3,
        };
    };
    CouncilDecision {
        decision: said
            .get("decision")
            .map_or_else(|| "No decision reached".into(), text),
        consensus: match said.get("consensus").and_then(Value::as_str) {
            Some("full") => "full",
            Some("majority") => "majority",
            _ => "split",
        },
        dissents: texts(said.get("dissents")),
        reasoning: said.get("reasoning").map(text).unwrap_or_default(),
        confidence: confidence(said.get("confidence")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn member() -> CouncilMember {
        serde_json::from_value(json!({ "role": "Critic", "profileName": "analyst" })).unwrap()
    }

    fn position(answer: Result<&str, &str>) -> CouncilPositionRow {
        let answer = answer.map(str::to_string).map_err(str::to_string);
        parse_position(&member(), "run", 2, answer)
    }

    #[test]
    fn a_member_needs_a_role_and_a_profile() {
        assert_eq!(member().weight, 1.0);
        assert_eq!(member().description, "");
        assert!(serde_json::from_value::<CouncilMember>(json!({ "role": "Critic" })).is_err());
    }

    #[test]
    fn a_position_is_read_from_the_json_in_an_answer() {
        let p = position(Ok(
            "Sure:\n```json\n{\"position\":\"No\",\"confidence\":1.7,\"keyPoints\":[\"cost\",3]}\n```",
        ));
        assert_eq!((p.member_role.as_str(), p.round), ("Critic", 2));
        assert_eq!(p.position, "No");
        assert_eq!(p.confidence, 1.0);
        assert_eq!(p.key_points, json!(["cost", "3"]));
        assert_eq!(p.agreements, json!([]));
    }

    #[test]
    fn free_text_and_failures_are_positions_too() {
        let p = position(Ok("I would not."));
        assert_eq!((p.position.as_str(), p.confidence), ("I would not.", 0.5));
        let p = position(Err("gateway said {\"position\":\"Yes\"}"));
        assert_eq!(
            (p.position.as_str(), p.confidence),
            ("Error: gateway said {\"position\":\"Yes\"}", 0.0)
        );
    }

    #[test]
    fn a_decision_never_claims_an_agreement_nobody_stated() {
        let d = parse_decision("Go ahead.".into());
        assert_eq!((d.decision.as_str(), d.consensus), ("Go ahead.", "split"));
        let d = parse_decision(
            r#"{"decision":"Go","consensus":"unanimous","dissents":["CFO"],"confidence":0.9}"#
                .into(),
        );
        assert_eq!((d.consensus, d.confidence), ("split", 0.9));
        assert_eq!(d.dissents, ["CFO"]);
    }
}
