//! The system prompt of a chat, composed as the TS `SoulManager` did.

use regex::RegexBuilder;
use serde_json::Value;

use crate::db::skills::SkillRow;
use crate::db::soul::PersonalityRow;

/// Prompt budget when neither the personality nor the soul config sets one
/// (the TS `maxPromptTokens` default), and what a token counts for.
pub const DEFAULT_MAX_PROMPT_TOKENS: u64 = 64_000;
const CHARS_PER_TOKEN: usize = 4;

/// Longer trigger patterns are looked for as plain text.
const MAX_PATTERN_CHARS: usize = 500;

pub struct PromptParts<'a> {
    pub personality: Option<&'a PersonalityRow>,
    /// Name and text of the reasoning strategy.
    pub strategy: Option<(&'a str, &'a str)>,
    /// Recalled memories and knowledge.
    pub context: &'a str,
    pub skills: &'a [SkillRow],
    /// What the user says; decides which skills are spelled out.
    pub message: &'a str,
    pub viewport_hint: Option<&'a str>,
    pub max_prompt_tokens: u64,
}

fn strings(v: &Value) -> impl Iterator<Item = &str> {
    v.as_array().into_iter().flatten().filter_map(Value::as_str)
}

/// Whether the skill is about the message: one of its trigger patterns
/// matches or, without any, a longer word of its name occurs.
fn is_relevant(skill: &SkillRow, message: &str) -> bool {
    let lower = message.to_lowercase();
    let mut patterns = strings(&skill.trigger_patterns).peekable();
    if patterns.peek().is_none() {
        return skill
            .name
            .to_lowercase()
            .split_whitespace()
            .any(|word| word.chars().count() > 3 && lower.contains(word));
    }
    patterns.any(|pattern| {
        let regex = (pattern.chars().count() <= MAX_PATTERN_CHARS)
            .then(|| {
                RegexBuilder::new(pattern)
                    .case_insensitive(true)
                    .build()
                    .ok()
            })
            .flatten();
        match regex {
            Some(regex) => regex.is_match(message),
            None => lower.contains(&pattern.to_lowercase()),
        }
    })
}

fn identity(p: &PersonalityRow) -> String {
    let mut prompt = if p.description.is_empty() {
        p.system_prompt.clone()
    } else {
        format!(
            "You are {}. {}\n\n{}",
            p.name, p.description, p.system_prompt
        )
    };
    if let Some(traits) = p.traits.as_object().filter(|t| !t.is_empty()) {
        prompt.push_str("\n\n## Personality Traits");
        for (name, value) in traits {
            prompt.push_str(&format!(
                "\n- {name}: {}",
                value.as_str().unwrap_or("balanced")
            ));
        }
    }
    prompt
}

fn catalogue(skills: &[SkillRow]) -> String {
    let mut text = String::from(
        "## Available Skills\nYou have access to the following skills. Full instructions are \
         activated when the skill is relevant to the conversation.",
    );
    for skill in skills {
        let name = &skill.name;
        let description = match skill.description.trim() {
            "" => name,
            description => description,
        };
        text.push_str(&format!("\n- **{name}**: {description}"));
        if !skill.use_when.is_empty() {
            text.push_str(&format!(" Use when: {}.", skill.use_when));
        }
        if !skill.do_not_use_when.is_empty() {
            text.push_str(&format!(" Don't use when: {}.", skill.do_not_use_when));
        }
        if skill.routing == "explicit" {
            text.push_str(&format!(" To perform {name} tasks, use the {name} skill."));
        }
    }
    text
}

/// Where a skill puts its files: `outputs/{skill}/{date}/`.
fn output_dir(name: &str) -> String {
    let slug: Vec<String> = name
        .to_lowercase()
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|part| !part.is_empty())
        .map(str::to_string)
        .collect();
    let date = chrono::Utc::now().format("%Y-%m-%d");
    format!("outputs/{}/{date}/", slug.join("-"))
}

/// A skill spelled out; `None` when it has nothing to say.
fn full_skill(skill: &SkillRow) -> Option<String> {
    if skill.instructions.is_empty() && skill.success_criteria.is_empty() {
        return None;
    }
    let instructions = skill
        .instructions
        .replace("{{output_dir}}", &output_dir(&skill.name));
    let mut text = format!("\n\n## Skill: {}\n{instructions}", skill.name);
    let tools: Vec<&str> = strings(&skill.mcp_tools_allowed).collect();
    if !tools.is_empty() {
        text.push_str(&format!(
            "\n\n[MCP tool restriction: only {} may be used while this skill is active.]",
            tools.join(", ")
        ));
    }
    if !skill.success_criteria.is_empty() {
        text.push_str(&format!("\n\nSuccess criteria: {}", skill.success_criteria));
    }
    Some(text)
}

/// Compose the system prompt; empty when there is nothing to say.
pub fn compose(parts: &PromptParts<'_>) -> String {
    let max_chars = usize::try_from(parts.max_prompt_tokens)
        .unwrap_or(usize::MAX)
        .saturating_mul(CHARS_PER_TOKEN);

    let mut sections = Vec::new();
    if let Some(personality) = parts.personality {
        sections.push(identity(personality));
    }
    if let Some((name, text)) = parts.strategy.filter(|(_, text)| !text.is_empty()) {
        sections.push(format!("## Reasoning Strategy: {name}\n{text}"));
    }
    if !parts.context.is_empty() {
        sections.push(parts.context.to_string());
    }
    if !parts.skills.is_empty() {
        sections.push(catalogue(parts.skills));
    }
    let mut prompt = sections.join("\n\n");
    if let Some((end, _)) = prompt.char_indices().nth(max_chars) {
        prompt.truncate(end);
    }

    // A skill is spelled out in full or not at all.
    let mut used = prompt.chars().count();
    for skill in parts
        .skills
        .iter()
        .filter(|s| is_relevant(s, parts.message))
    {
        let Some(text) = full_skill(skill) else {
            continue;
        };
        used = used.saturating_add(text.chars().count());
        if used > max_chars {
            break;
        }
        prompt.push_str(&text);
    }

    let hint = match parts.viewport_hint {
        Some("mobile") => {
            "[Interface: mobile — prefer concise responses; avoid wide tables and long code blocks.]"
        }
        Some("tablet") => "[Interface: tablet — use moderate formatting width.]",
        Some("desktop") => {
            "[Interface: desktop — wide formatting is available; tables and code blocks render well.]"
        }
        _ => "",
    };
    if !hint.is_empty() {
        if !prompt.is_empty() {
            prompt.push_str("\n\n");
        }
        prompt.push_str(hint);
    }
    prompt
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn skill(name: &str, patterns: Value, instructions: &str) -> SkillRow {
        SkillRow {
            id: name.into(),
            name: name.into(),
            description: String::new(),
            instructions: instructions.into(),
            tools: json!([]),
            trigger_patterns: patterns,
            enabled: true,
            source: "user".into(),
            status: "active".into(),
            usage_count: 0,
            last_used_at: None,
            created_at: 0,
            updated_at: 0,
            personality_id: None,
            use_when: String::new(),
            do_not_use_when: String::new(),
            success_criteria: String::new(),
            routing: "fuzzy".into(),
            autonomy_level: "L1".into(),
            mcp_tools_allowed: json!([]),
            output_schema: None,
        }
    }

    fn prompt(skills: &[SkillRow], message: &str, max_prompt_tokens: u64) -> String {
        compose(&PromptParts {
            personality: None,
            strategy: None,
            context: "",
            skills,
            message,
            viewport_hint: None,
            max_prompt_tokens,
        })
    }

    #[test]
    fn every_skill_is_listed_and_the_relevant_ones_are_spelled_out() {
        let mut review = skill("Code Review", json!([]), "Look at {{output_dir}}");
        review.use_when = "reviewing".into();
        review.success_criteria = "no bugs".into();
        review.mcp_tools_allowed = json!(["git_diff", "git_log"]);
        let skills = [
            review,
            skill(
                "Deploy",
                json!(["\\bship (it|this)\\b"]),
                "Run the pipeline",
            ),
            skill("Odd", json!(["(unclosed"]), "Balance it"),
        ];
        let text = prompt(&skills, "please REVIEW my patch", DEFAULT_MAX_PROMPT_TOKENS);
        assert!(text.contains("- **Code Review**: Code Review Use when: reviewing."));
        assert!(text.contains("- **Deploy**: Deploy"));
        assert!(text.contains("## Skill: Code Review\nLook at outputs/code-review/20"));
        assert!(text.contains("only git_diff, git_log may be used"));
        assert!(text.contains("Success criteria: no bugs"));
        assert!(!text.contains("Run the pipeline"));

        let text = prompt(&skills, "Ship this now", DEFAULT_MAX_PROMPT_TOKENS);
        assert!(text.contains("Run the pipeline"));
        assert!(!text.contains("## Skill: Code Review"));
        // A pattern that is no regular expression is looked for as it is.
        let text = prompt(&skills, "an (UNCLOSED one", DEFAULT_MAX_PROMPT_TOKENS);
        assert!(text.contains("Balance it"));
    }

    #[test]
    fn the_budget_cuts_the_base_but_never_a_skill_in_half() {
        let skills = [
            skill("alpha skill", json!(["go"]), &"é".repeat(300)),
            skill("beta skill", json!(["go"]), &"b".repeat(300)),
        ];
        let base = prompt(&skills, "nothing here", 1_000).chars().count() as u64;
        // Room for the first one only.
        let text = prompt(&skills, "go", base / 4 + 100);
        assert!(text.contains(&"é".repeat(300)));
        assert!(!text.contains("## Skill: beta"));
        assert_eq!(prompt(&skills, "go", 10).chars().count(), 40);
    }
}
