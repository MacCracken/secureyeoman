//! Reading a streamed completion, in the Anthropic and OpenAI formats.

use serde_json::Value;

use super::call::{Call, Caller};
use super::guardrail::{Blocked, Filter};
use super::usage::Usage;
use super::{LlmError, Target};

/// A finished reply.
#[derive(Debug)]
pub struct Reply {
    pub content: String,
    /// The model the provider says it used.
    pub model: String,
    pub tokens_used: u64,
}

/// Longest line of an event stream. A line carries a few words of the reply;
/// one that does not end would fill the memory.
const MAX_LINE_BYTES: usize = 4 * 1024 * 1024;

/// Turns the bytes of a provider's event stream into text.
struct Decoder {
    /// Bytes of a line that is not complete yet. Kept as bytes: a chunk may
    /// end within a character.
    pending: Vec<u8>,
    content: String,
    model: String,
    usage: Usage,
    /// The model said it was done.
    finished: bool,
    /// Nothing follows.
    closed: bool,
}

impl Decoder {
    fn new(model: &str) -> Self {
        Self {
            pending: Vec::new(),
            content: String::new(),
            model: model.to_string(),
            usage: Usage::default(),
            finished: false,
            closed: false,
        }
    }

    /// Take the next bytes; returns the text they add.
    fn push(&mut self, bytes: &[u8]) -> Result<String, String> {
        self.pending.extend_from_slice(bytes);
        let before = self.content.len();
        while let Some(end) = self.pending.iter().position(|&b| b == b'\n') {
            let line: Vec<u8> = self.pending.drain(..=end).collect();
            self.line(&line)?;
        }
        if self.pending.len() > MAX_LINE_BYTES {
            return Err("an event is too long".into());
        }
        Ok(self.content[before..].to_string())
    }

    /// The stream ended; returns the text of an unterminated last line.
    fn end(&mut self) -> Result<String, String> {
        let before = self.content.len();
        let line = std::mem::take(&mut self.pending);
        self.line(&line)?;
        if !self.finished {
            return Err("the reply ended before it was complete".into());
        }
        if self.content.trim().is_empty() {
            return Err("the model returned an empty reply".into());
        }
        Ok(self.content[before..].to_string())
    }

    fn line(&mut self, line: &[u8]) -> Result<(), String> {
        let Some(data) = line.strip_prefix(b"data:") else {
            // Event names, comments and the blank lines between events.
            return Ok(());
        };
        let data = data.trim_ascii();
        if data.is_empty() {
            return Ok(());
        }
        if data == b"[DONE]" {
            self.finished = true;
            self.closed = true;
            return Ok(());
        }
        let event: Value = serde_json::from_slice(data).map_err(|_| {
            let data = String::from_utf8_lossy(data);
            let start: String = data.chars().take(super::MAX_ERROR_CHARS).collect();
            format!("unreadable event: {start}")
        })?;
        self.event(&event)
    }

    fn event(&mut self, event: &Value) -> Result<(), String> {
        if let Some(error) = event.get("error").filter(|e| !e.is_null()) {
            return Err(error["message"]
                .as_str()
                .or(error.as_str())
                .map_or_else(|| error.to_string(), str::to_string));
        }
        let choice = &event["choices"][0];
        let delta = &event["delta"];
        for part in [event, &event["message"]] {
            if let Some(model) = part["model"].as_str().filter(|m| !m.is_empty()) {
                self.model = model.to_string();
            }
            self.usage.note(&part["usage"]);
        }
        for text in [&choice["delta"]["content"], &delta["text"]] {
            self.content.push_str(text.as_str().unwrap_or_default());
        }
        let stopped = choice["finish_reason"]
            .as_str()
            .or(delta["stop_reason"].as_str())
            .filter(|reason| !reason.is_empty());
        match stopped {
            Some("error") => return Err("the provider stopped with an error".into()),
            Some("refusal") => {
                // What came before a refusal is not an answer.
                self.content.clear();
                return Err("the model declined to answer".into());
            }
            Some(_) => self.finished = true,
            None => {}
        }
        if event["type"] == "message_stop" {
            self.finished = true;
            self.closed = true;
        }
        Ok(())
    }
}

/// A reply that is coming in.
pub struct ReplyStream {
    response: reqwest::Response,
    decoder: Decoder,
    provider: &'static str,
    /// `None` once the reply is over.
    call: Option<Call>,
    filter: Filter,
    /// What the filter let through.
    content: String,
}

impl ReplyStream {
    pub async fn open(
        caller: Caller,
        target: &Target,
        mut messages: Vec<Value>,
    ) -> Result<Self, LlmError> {
        let call = Call::begin(caller, target, &mut messages).await?;
        let response = match target.send(&messages, true).await {
            Ok(response) => response,
            Err(e) => {
                call.failed();
                return Err(e);
            }
        };
        Ok(Self {
            response,
            decoder: Decoder::new(&target.model),
            provider: target.provider.id,
            filter: call.filter(),
            call: Some(call),
            content: String::new(),
        })
    }

    /// The next piece of text; `None` once the reply is complete. After an
    /// error, [`Self::content`] is what had arrived.
    pub async fn next_text(&mut self) -> Result<Option<String>, LlmError> {
        let next = self.advance().await;
        match &next {
            Ok(Some(text)) => self.content.push_str(text),
            Ok(None) | Err(LlmError::BlockedReply) => {
                if let Some(call) = self.call.take() {
                    let decoder = &self.decoder;
                    call.answered(&decoder.model, &decoder.usage, &self.filter.found);
                }
            }
            Err(_) => {
                if let Some(call) = self.call.take() {
                    call.failed();
                }
            }
        }
        // What came before a refusal or a blocked phrase is not an answer.
        if matches!(next, Err(LlmError::BlockedReply)) || self.decoder.content.is_empty() {
            self.content.clear();
        }
        next
    }

    async fn advance(&mut self) -> Result<Option<String>, LlmError> {
        let provider = self.provider;
        let failed = |e: String| LlmError::Upstream(format!("{provider} stream error: {e}"));
        let blocked = |Blocked| LlmError::BlockedReply;
        while !self.decoder.closed {
            let chunk = match self.response.chunk().await {
                Ok(Some(chunk)) => chunk,
                // A connection lost after the last word took nothing with it.
                Err(e) if !self.decoder.finished => return Err(failed(super::reason(e))),
                Ok(None) | Err(_) => {
                    self.decoder.closed = true;
                    break;
                }
            };
            let text = self.decoder.push(&chunk).map_err(failed)?;
            let text = self.filter.push(&text).map_err(blocked)?;
            if !text.is_empty() {
                return Ok(Some(text));
            }
        }
        let rest = self.decoder.end().map_err(failed)?;
        let mut text = self.filter.push(&rest).map_err(blocked)?;
        text += &self.filter.end(&self.decoder.content).map_err(blocked)?;
        Ok((!text.is_empty()).then_some(text))
    }

    /// The text so far.
    pub fn content(&self) -> &str {
        &self.content
    }

    pub fn into_reply(self) -> Reply {
        Reply {
            tokens_used: self.decoder.usage.tokens(),
            content: self.content,
            model: self.decoder.model,
        }
    }

    /// Wait for the whole reply.
    pub async fn collect(mut self) -> Result<Reply, LlmError> {
        while self.next_text().await?.is_some() {}
        Ok(self.into_reply())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const OPENAI: &str = "data: {\"model\":\"gpt-4o-2024\",\"choices\":[{\"delta\":{\"content\":\"Grüße, \"}}]}\n\n\
        data: {\"choices\":[{\"delta\":{\"content\":\"日本 🌍\"}}]}\r\n\r\n\
        data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n\
        data: {\"choices\":[],\"usage\":{\"prompt_tokens\":7,\"completion_tokens\":5,\"total_tokens\":12}}\n\n\
        data: [DONE]\n\n";

    const ANTHROPIC: &str = "event: message_start\n\
        data: {\"type\":\"message_start\",\"message\":{\"model\":\"claude-x\",\"usage\":{\"input_tokens\":10,\"cache_creation_input_tokens\":3,\"cache_read_input_tokens\":4,\"output_tokens\":1}}}\n\n\
        event: ping\ndata: {\"type\":\"ping\"}\n\n\
        data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"hm\"}}\n\n\
        data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"Hello\"}}\n\n\
        data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"input_tokens\":10,\"output_tokens\":20}}\n\n\
        data: {\"type\":\"message_stop\"}\n\n";

    /// Decode `body` in chunks of `size` bytes: the streamed text and the end.
    fn decode(body: &str, size: usize) -> (String, Decoder, Result<String, String>) {
        let mut decoder = Decoder::new("asked-for");
        let mut streamed = String::new();
        for chunk in body.as_bytes().chunks(size) {
            match decoder.push(chunk) {
                Ok(text) => streamed.push_str(&text),
                Err(e) => return (streamed, decoder, Err(e)),
            }
        }
        let end = decoder.end();
        (streamed, decoder, end)
    }

    #[test]
    fn characters_and_events_survive_any_split() {
        for size in 1..OPENAI.len() {
            let (streamed, decoder, end) = decode(OPENAI, size);
            end.unwrap();
            assert_eq!(streamed, "Grüße, 日本 🌍", "chunks of {size}");
            assert_eq!(decoder.content, streamed);
            assert_eq!(decoder.model, "gpt-4o-2024");
            assert_eq!(decoder.usage.tokens(), 12);
        }
    }

    #[test]
    fn anthropic_usage_is_the_highest_of_the_running_totals() {
        let (streamed, decoder, end) = decode(ANTHROPIC, 50);
        end.unwrap();
        assert_eq!(streamed, "Hello");
        assert_eq!(decoder.model, "claude-x");
        // 10 input + 3 written to and 4 read from the cache + 20 output.
        assert_eq!(decoder.usage.tokens(), 37);
    }

    #[test]
    fn errors_inside_the_stream_are_errors() {
        for (body, message) in [
            (
                "data: {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Overloaded\"}}\n\n",
                "Overloaded",
            ),
            (
                "data: {\"error\":\"model not loaded\",\"choices\":[{\"finish_reason\":\"error\"}]}\n\ndata: [DONE]\n\n",
                "model not loaded",
            ),
            (
                "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"error\"}]}\n\ndata: [DONE]\n\n",
                "stopped with an error",
            ),
            (
                "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"refusal\"}}\n\n",
                "declined",
            ),
            ("data: upstream exploded\n\n", "upstream exploded"),
        ] {
            let error = decode(body, 16).2.unwrap_err();
            assert!(error.contains(message), "{body}: {error}");
        }
    }

    #[test]
    fn a_reply_that_stops_early_or_says_nothing_is_not_finished() {
        let cut = &OPENAI[..OPENAI.find("data: {\"choices\":[{\"delta\":{},").unwrap()];
        let (streamed, decoder, end) = decode(cut, 9);
        assert!(end.unwrap_err().contains("before it was complete"));
        assert_eq!(streamed, decoder.content, "the partial text stays readable");

        // An empty reason on every event is not a stop.
        let body =
            "data: {\"choices\":[{\"delta\":{\"content\":\"a\"},\"finish_reason\":\"\"}]}\n\n";
        assert!(decode(body, 9).2.is_err());

        let (_, _, end) = decode("data: [DONE]\n\n", 5);
        assert!(end.unwrap_err().contains("empty"));
    }

    #[test]
    fn a_line_that_does_not_end_is_refused() {
        let mut decoder = Decoder::new("m");
        let chunk = vec![b'x'; 64 * 1024];
        for _ in 0..MAX_LINE_BYTES / chunk.len() {
            decoder.push(&chunk).unwrap();
        }
        let error = decoder.push(b"x").unwrap_err();
        assert!(error.contains("too long"), "{error}");
    }

    #[test]
    fn a_last_line_without_a_newline_counts() {
        let body =
            "data:{\"choices\":[{\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}";
        let (streamed, _, end) = decode(body, 8);
        assert_eq!(streamed + &end.unwrap(), "ok");
    }
}
