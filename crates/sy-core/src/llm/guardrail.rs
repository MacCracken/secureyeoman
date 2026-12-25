//! The content guardrails of the security policy: personal data is found or
//! replaced and blocked phrases are kept out, in what a model is asked and in
//! what it answers.

use std::collections::BTreeSet;

use regex::{Regex, RegexBuilder};
use serde_json::{Value, json};
use sqlx::PgPool;

use super::LlmError;
use crate::privacy::{self, MAX_PII_CHARS};

/// What a block list entry starts with that is a pattern, not a phrase.
const PATTERN_PREFIX: &str = "regex:";
/// Longest entry.
const MAX_ENTRY_CHARS: usize = 200;

/// What a blocked phrase is replaced with where it does not refuse the request.
const MASK: &str = "[BLOCKED]";

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
enum PiiMode {
    #[default]
    Disabled,
    /// Reported in the audit log only.
    DetectOnly,
    Redact,
}

impl PiiMode {
    fn of(value: &Value) -> Option<Self> {
        match value.as_str()? {
            "disabled" => Some(Self::Disabled),
            "detect_only" => Some(Self::DetectOnly),
            "redact" => Some(Self::Redact),
            _ => None,
        }
    }
}

/// The rules of one model call. The default has none.
#[derive(Debug, Clone, Default)]
pub struct Guardrails {
    pii: PiiMode,
    blocked: Vec<Regex>,
    /// Most characters a blocked phrase has; `None` when one is a pattern,
    /// which can match any length.
    longest: Option<usize>,
}

/// What was found, for the audit log; never the text itself.
#[derive(Debug, Default)]
pub struct Found {
    pii: BTreeSet<&'static str>,
    phrase: bool,
}

impl Found {
    pub fn is_empty(&self) -> bool {
        self.pii.is_empty() && !self.phrase
    }

    pub fn blocked(&self) -> bool {
        self.phrase
    }

    /// `findingTypes` as the TS gateway wrote it, and the kinds of the data.
    pub fn describe(&self) -> Value {
        let types: Vec<&str> = [("pii", !self.pii.is_empty()), ("block_list", self.phrase)]
            .into_iter()
            .filter_map(|(name, found)| found.then_some(name))
            .collect();
        json!({ "findingTypes": types, "pii": self.pii })
    }
}

/// A phrase that must not get through was in the text.
#[derive(Debug, PartialEq, Eq)]
pub struct Blocked;

/// Whether words of this character's script are set apart by spaces and have
/// no endings of other letters: in the others a phrase counts wherever it is.
fn bounds_a_word(c: char) -> bool {
    c.is_lowercase() || c.is_uppercase() || c.is_numeric() || c == '_'
}

/// A block list entry: a phrase, matched as whole words whatever the case, or
/// a pattern after `regex:`.
fn compile(entry: &str) -> Result<Regex, String> {
    if entry.trim().is_empty() {
        return Err("an empty entry".into());
    }
    if entry.chars().count() > MAX_ENTRY_CHARS {
        let start: String = entry.chars().take(20).collect();
        return Err(format!(
            "\"{start}…\" has more than {MAX_ENTRY_CHARS} characters"
        ));
    }
    let pattern = match entry.strip_prefix(PATTERN_PREFIX) {
        Some(pattern) => pattern.to_string(),
        None => {
            let edge = |c: Option<char>| {
                if c.is_some_and(bounds_a_word) {
                    r"\b"
                } else {
                    ""
                }
            };
            format!(
                "{}{}{}",
                edge(entry.chars().next()),
                regex::escape(entry),
                edge(entry.chars().next_back())
            )
        }
    };
    let regex = RegexBuilder::new(&pattern)
        .case_insensitive(true)
        .build()
        .map_err(|_| format!("\"{entry}\" is not a pattern this server can match"))?;
    if regex.is_match("") {
        return Err(format!("\"{entry}\" matches everything"));
    }
    Ok(regex)
}

/// Why a block list cannot be enforced, if so.
pub fn check_block_list(list: &Value) -> Result<(), String> {
    list.as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .try_for_each(|entry| compile(entry).map(drop))
}

impl Guardrails {
    /// The rules of the stored security policy, with what the personality has
    /// of its own (`contentGuardrails` of its body). One that cannot be read
    /// or applied is an error: the text must not go out unchecked.
    pub async fn load(pool: &PgPool, own: &Value) -> Result<Self, LlmError> {
        match crate::db::security::stored_policy(pool).await? {
            Some(policy) => Self::of(&policy, own).map_err(LlmError::Guardrails),
            None => Ok(Self::default()),
        }
    }

    fn of(policy: &Value, own: &Value) -> Result<Self, String> {
        if policy["contentGuardrailsEnabled"] != true {
            return Ok(Self::default());
        }
        let entries = || {
            [
                &policy["contentGuardrailsBlockList"],
                &own["blockListAdditions"],
            ]
            .into_iter()
            .filter_map(Value::as_array)
            .flatten()
            .filter_map(Value::as_str)
        };
        Ok(Self {
            pii: PiiMode::of(&own["piiMode"])
                .or_else(|| PiiMode::of(&policy["contentGuardrailsPiiMode"]))
                .unwrap_or_default(),
            blocked: entries().map(compile).collect::<Result<_, _>>()?,
            longest: entries().try_fold(0, |longest, entry| {
                (!entry.starts_with(PATTERN_PREFIX)).then(|| longest.max(entry.chars().count()))
            }),
        })
    }

    /// Check what a model is asked. A blocked phrase refuses the request when
    /// it is in what was said last; in the prompt and in earlier turns, which
    /// would refuse every request after it, it is masked.
    pub fn check_prompt(&self, messages: &mut [Value], found: &mut Found) -> Result<(), Blocked> {
        let last = messages
            .iter()
            .rposition(|m| m["role"] == "assistant")
            .map_or(0, |answer| answer + 1);
        let mut refused = false;
        for (i, message) in messages.iter_mut().enumerate() {
            let said_last = i >= last && message["role"] != "system";
            each_text(message, false, &mut |text| {
                for phrase in &self.blocked {
                    if phrase.is_match(text) {
                        found.phrase = true;
                        refused |= said_last;
                        *text = phrase.replace_all(text, MASK).into_owned();
                    }
                }
                self.check_pii(text, found);
            });
        }
        if refused { Err(Blocked) } else { Ok(()) }
    }

    /// Check an answer that came in one piece.
    pub fn check_answer(&self, answer: &mut Value, found: &mut Found) -> Result<(), Blocked> {
        each_text(answer, false, &mut |text| {
            found.phrase |= self.blocked.iter().any(|phrase| phrase.is_match(text));
            self.check_pii(text, found);
        });
        if found.phrase { Err(Blocked) } else { Ok(()) }
    }

    fn check_pii(&self, text: &mut String, found: &mut Found) {
        if self.pii == PiiMode::Disabled {
            return;
        }
        let finds = privacy::find_pii(text, 0);
        if finds.is_empty() {
            return;
        }
        found.pii.extend(finds.iter().map(|(_, kind)| *kind));
        if self.pii == PiiMode::Redact {
            *text = redact(text, 0, text.len(), &finds);
        }
    }
}

/// The fields of messages and answers that hold what was said, thought or
/// called for.
const TEXT_FIELDS: &[&str] = &[
    "content",
    "text",
    "thinking",
    "reasoning",
    "reasoning_content",
    "refusal",
    "arguments",
];

fn each_text(value: &mut Value, is_text: bool, check: &mut impl FnMut(&mut String)) {
    match value {
        Value::String(text) if is_text => check(text),
        Value::Array(items) => {
            for item in items {
                each_text(item, is_text, check);
            }
        }
        Value::Object(fields) => {
            for (name, field) in fields {
                match name.as_str() {
                    "input" => every_string(field, check),
                    name => each_text(field, TEXT_FIELDS.contains(&name), check),
                }
            }
        }
        _ => {}
    }
}

/// What an Anthropic model calls a tool with: an object, with the names the
/// tool gives its fields.
fn every_string(value: &mut Value, check: &mut impl FnMut(&mut String)) {
    match value {
        Value::String(text) => check(text),
        Value::Array(items) => items.iter_mut().for_each(|item| every_string(item, check)),
        Value::Object(fields) => fields.values_mut().for_each(|f| every_string(f, check)),
        _ => {}
    }
}

/// `text[start..end]` without the finds in it; none of them crosses `end`.
fn redact(
    text: &str,
    start: usize,
    end: usize,
    finds: &[(std::ops::Range<usize>, &'static str)],
) -> String {
    let mut out = String::with_capacity(end - start);
    let mut at = start;
    for (range, kind) in finds.iter().filter(|(range, _)| range.end <= end) {
        out.push_str(&text[at..range.start]);
        out.push_str(match *kind {
            "email" => "[EMAIL REDACTED]",
            "phone" => "[PHONE REDACTED]",
            "ssn" => "[SSN REDACTED]",
            "credit_card" => "[CARD REDACTED]",
            _ => "[IP REDACTED]",
        });
        at = range.end;
    }
    out.push_str(&text[at..end]);
    out
}

/// Lets a streamed reply through, except for its end as long as that can be
/// the beginning of something that must not get out. Without rules nothing is
/// held back.
pub struct Filter {
    rules: Guardrails,
    /// The text that waits, after the last character that was let through: it
    /// tells whether a word begins here.
    text: String,
    /// Where the waiting text starts.
    start: usize,
    pub found: Found,
}

impl Filter {
    pub fn new(rules: Guardrails) -> Self {
        Self {
            rules,
            text: String::new(),
            start: 0,
            found: Found::default(),
        }
    }

    /// Take the next piece; returns what can go out.
    pub fn push(&mut self, piece: &str) -> Result<String, Blocked> {
        self.text.push_str(piece);
        self.release(false)
    }

    /// The reply is complete, `whole` is its text; returns the rest.
    pub fn end(&mut self, whole: &str) -> Result<String, Blocked> {
        let rest = self.release(true)?;
        if self.rules.pii == PiiMode::DetectOnly {
            let finds = privacy::find_pii(whole, 0);
            self.found.pii.extend(finds.iter().map(|(_, kind)| *kind));
        }
        Ok(rest)
    }

    fn release(&mut self, complete: bool) -> Result<String, Blocked> {
        let (text, start) = (self.text.as_str(), self.start);
        let hold = match self.rules.longest {
            _ if complete => 0,
            // A pattern can match any length: all of the reply waits.
            None if !self.rules.blocked.is_empty() => return Ok(String::new()),
            longest => longest.unwrap_or(0),
        };
        let blocked = self.rules.blocked.iter().any(|phrase| {
            phrase
                .find_at(text, start)
                // At the end of the text it can still become another word.
                .is_some_and(|m| complete || m.end() < text.len())
        });
        if blocked {
            self.found.phrase = true;
            return Err(Blocked);
        }

        let redacts = self.rules.pii == PiiMode::Redact;
        let hold = match redacts && !complete {
            true => hold.max(MAX_PII_CHARS),
            false => hold,
        };
        // A phrase or number that begins before `end` is all in the text, and
        // so is the character after it.
        let mut end = match hold {
            0 => text.len(),
            _ => text[start..]
                .char_indices()
                .rev()
                .nth(hold - 1)
                .map_or(start, |(i, _)| start + i),
        };
        let mut finds = Vec::new();
        if redacts {
            finds = privacy::find_pii(text, start);
            if !complete {
                end = before_finds(text, start, end, &finds);
            }
            let out = finds.iter().filter(|(range, _)| range.end <= end);
            self.found.pii.extend(out.map(|(_, kind)| *kind));
        }
        if end == start {
            return Ok(String::new());
        }
        let out = redact(text, start, end, &finds);
        let last = text[..end].chars().next_back().map_or(0, char::len_utf8);
        self.text.drain(..end - last);
        self.start = last;
        Ok(out)
    }
}

/// The last place up to `end` that no find crosses, nor what could be part of
/// an e-mail address: one can be of any length, and is known by its middle.
fn before_finds(
    text: &str,
    start: usize,
    mut end: usize,
    finds: &[(std::ops::Range<usize>, &'static str)],
) -> usize {
    loop {
        let from = end;
        if text[end..].starts_with(privacy::in_email) {
            end = text[start..end]
                .rfind(|c| !privacy::in_email(c))
                .map_or(start, |i| {
                    let other = start + i;
                    other + text[other..].chars().next().map_or(0, char::len_utf8)
                });
        }
        if let Some((range, _)) = finds.iter().find(|(r, _)| r.start < end && end < r.end) {
            end = range.start;
        }
        if end == from {
            return end;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rules(pii: &str, block: &[&str]) -> Guardrails {
        let policy = json!({
            "contentGuardrailsEnabled": true,
            "contentGuardrailsPiiMode": pii,
            "contentGuardrailsBlockList": block,
        });
        Guardrails::of(&policy, &Value::Null).unwrap()
    }

    /// The reply as it goes out when it comes in pieces of `size` characters.
    fn stream(rules: &Guardrails, reply: &str, size: usize) -> (Vec<String>, Result<(), Blocked>) {
        let mut filter = Filter::new(rules.clone());
        let mut out = Vec::new();
        let chars: Vec<char> = reply.chars().collect();
        for piece in chars.chunks(size) {
            match filter.push(&piece.iter().collect::<String>()) {
                Ok(text) => out.push(text),
                Err(e) => return (out, Err(e)),
            }
        }
        let end = filter.end(reply).map(|text| out.push(text));
        (out, end)
    }

    #[test]
    fn no_rules_hold_nothing_back() {
        for rules in [
            Guardrails::default(),
            rules("disabled", &[]),
            rules("detect_only", &[]),
        ] {
            let reply = "Write to ann@example.org.";
            let (out, end) = stream(&rules, reply, 1);
            end.unwrap();
            assert!(out[..reply.len()].iter().all(|piece| piece.len() == 1));
        }
    }

    #[test]
    fn personal_data_is_replaced_however_the_reply_is_split() {
        let rules = rules("redact", &[]);
        for (reply, expected) in [
            (
                "Ann: ann.lee@mail.example.org, +1 (555) 123-4567 or 555.123.4567.",
                "Ann: [EMAIL REDACTED], +[PHONE REDACTED] or [PHONE REDACTED].",
            ),
            (
                "Karte 4111 1111 1111 1111, SSN 078-05-1120, Gerät 192.168.0.17 – fertig 🌍",
                "Karte [CARD REDACTED], SSN [SSN REDACTED], Gerät [IP REDACTED] – fertig 🌍",
            ),
            // The number is within the address, and the address at the end.
            ("so 555-123-4567@x.example.org", "so [EMAIL REDACTED]"),
            (
                "Version 1.2.3 of 2024-01-02, about 1234567 rows, a@b, 日本語のテキスト",
                "Version 1.2.3 of 2024-01-02, about 1234567 rows, a@b, 日本語のテキスト",
            ),
        ] {
            for size in 1..=reply.chars().count() {
                let (out, end) = stream(&rules, reply, size);
                end.unwrap();
                assert_eq!(out.concat(), expected, "pieces of {size}");
            }
            let mut whole = json!({ "choices": [{ "message": { "content": reply } }] });
            let mut found = Found::default();
            rules.check_answer(&mut whole, &mut found).unwrap();
            assert_eq!(whole["choices"][0]["message"]["content"], expected);
        }
    }

    #[test]
    fn only_as_much_as_needed_is_held_back() {
        let reply = "one two three four five six seven eight nine ten eleven twelve ".repeat(5);
        let (out, _) = stream(&rules("redact", &[]), &reply, 1);
        let mut late = 0;
        let mut gone = 0;
        for (i, piece) in out.iter().enumerate().take(reply.len()) {
            gone += piece.len();
            late = late.max(i + 1 - gone);
        }
        // The longest number, and the word it ends in.
        assert!((19..=25).contains(&late), "{late} characters");
    }

    #[test]
    fn a_blocked_phrase_never_begins_to_come_out() {
        let rules = rules("disabled", &["Project Falcon", "机密", "c++"]);
        for (reply, before) in [
            ("We call it project falcon, and", "We call it "),
            ("It is Project Falcon", "It is "),
            ("这是机密文件", "这是"),
            ("I like C++ a lot", "I like "),
        ] {
            for size in 1..=reply.chars().count() {
                let (out, end) = stream(&rules, reply, size);
                assert_eq!(end, Err(Blocked), "{reply}");
                assert!(before.starts_with(&out.concat()), "{out:?}");
            }
        }
        for reply in ["Project Falconer", "subproject falcon", "a Falcon project"] {
            for size in 1..=reply.len() {
                let (out, end) = stream(&rules, reply, size);
                end.unwrap();
                assert_eq!(out.concat(), reply);
            }
        }
    }

    #[test]
    fn a_pattern_makes_the_reply_wait() {
        let rules = rules("disabled", &["regex:falcon.*eagle"]);
        let (out, end) = stream(&rules, "the falcon and the eagle", 3);
        assert_eq!((out.concat().as_str(), end), ("", Err(Blocked)));
        let (out, end) = stream(&rules, "the eagle and the falcon", 3);
        end.unwrap();
        assert_eq!(out.last().unwrap(), "the eagle and the falcon");
    }

    #[test]
    fn a_phrase_refuses_what_was_said_last_and_is_masked_before() {
        let rules = rules("redact", &["falcon"]);
        let ask = |last: Value| {
            let mut messages = vec![
                json!({ "role": "system", "content": "Falcon is ours; ann@example.org" }),
                json!({ "role": "user", "content": "falcon?" }),
                json!({ "role": "assistant", "content": "no" }),
                json!({ "role": "user", "content": last }),
            ];
            let mut found = Found::default();
            let checked = rules.check_prompt(&mut messages, &mut found);
            (messages, checked, found.describe())
        };
        let (messages, checked, found) = ask("call 555-123-4567".into());
        checked.unwrap();
        assert_eq!(
            messages[0]["content"],
            "[BLOCKED] is ours; [EMAIL REDACTED]"
        );
        assert_eq!(messages[1]["content"], "[BLOCKED]?");
        assert_eq!(messages[3]["content"], "call [PHONE REDACTED]");
        assert_eq!(
            found,
            json!({ "findingTypes": ["pii", "block_list"], "pii": ["email", "phone"] })
        );
        assert_eq!(ask("tell me of FALCON".into()).1, Err(Blocked));
        let parts = json!([{ "type": "text", "text": "falcon" }]);
        assert_eq!(ask(parts).1, Err(Blocked));
        // What a tool is called with and answers, and not the ids of the call.
        let call = json!([
            { "type": "tool_use", "id": "5551234567", "name": "mail",
              "input": { "to": ["ann@example.org"], "n": 1 } },
            { "type": "tool_result", "tool_use_id": "5551234567", "content": "10.0.0.1" },
        ]);
        let (messages, checked, _) = ask(call);
        checked.unwrap();
        assert_eq!(
            messages[3]["content"],
            json!([
                { "type": "tool_use", "id": "5551234567", "name": "mail",
                  "input": { "to": ["[EMAIL REDACTED]"], "n": 1 } },
                { "type": "tool_result", "tool_use_id": "5551234567", "content": "[IP REDACTED]" },
            ])
        );
    }

    #[test]
    fn a_personality_has_rules_of_its_own_while_they_are_on() {
        let own = json!({ "piiMode": "redact", "blockListAdditions": ["eagle"] });
        let mut policy = json!({
            "contentGuardrailsEnabled": true, "contentGuardrailsBlockList": ["falcon"],
        });
        let rules = Guardrails::of(&policy, &own).unwrap();
        assert_eq!(rules.pii, PiiMode::Redact);
        assert_eq!((rules.blocked.len(), rules.longest), (2, Some(6)));
        policy["contentGuardrailsEnabled"] = false.into();
        assert!(Guardrails::of(&policy, &own).unwrap().blocked.is_empty());
    }

    #[test]
    fn a_list_that_cannot_be_enforced_is_refused() {
        for bad in ["", " ", "regex:(", "regex:a*", &"x".repeat(201)] {
            assert!(check_block_list(&json!(["fine", bad])).is_err(), "{bad}");
            let policy = json!({
                "contentGuardrailsEnabled": true, "contentGuardrailsBlockList": [bad],
            });
            assert!(Guardrails::of(&policy, &Value::Null).is_err(), "{bad}");
        }
        assert_eq!(check_block_list(&json!(["a", "regex:b+", "c++"])), Ok(()));
    }
}
