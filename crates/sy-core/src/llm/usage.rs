//! What the calls of a model used and cost.

use serde_json::Value;
use sqlx::PgPool;

use super::pricing;
use crate::db::models::{self, CallRecord};

/// Highest value seen of each count. The providers report running totals, and
/// Anthropic splits them over the first and the last events.
#[derive(Debug, Default)]
pub struct Usage {
    total: u64,
    /// Anthropic: input, cache creation, cache read. The input leaves out what
    /// the cache holds.
    parts: [u64; 3],
    /// OpenAI: the prompt, with the part of it that was cached.
    prompt: u64,
    cached: u64,
    output: u64,
}

impl Usage {
    /// Take the counts of a `usage` object, if it is one.
    pub fn note(&mut self, usage: &Value) {
        let count = |name| usage[name].as_u64().unwrap_or(0);
        self.total = self.total.max(count("total_tokens"));
        for (part, name) in self.parts.iter_mut().zip([
            "input_tokens",
            "cache_creation_input_tokens",
            "cache_read_input_tokens",
        ]) {
            *part = (*part).max(count(name));
        }
        self.prompt = self.prompt.max(count("prompt_tokens"));
        let cached = usage["prompt_tokens_details"]["cached_tokens"].as_u64();
        self.cached = self.cached.max(cached.unwrap_or(0));
        self.output = self
            .output
            .max(count("output_tokens"))
            .max(count("completion_tokens"));
    }

    /// Tokens of the prompt, those written to and read from the cache included.
    pub fn input(&self) -> u64 {
        self.prompt.max(self.parts.iter().sum())
    }

    /// Tokens of the prompt that were read from the cache.
    fn cached(&self) -> u64 {
        self.cached.max(self.parts[2])
    }

    pub fn tokens(&self) -> u64 {
        self.total.max(self.input() + self.output)
    }

    /// In US dollars; 0 for a model whose price is not known.
    fn cost(&self, provider: &str, models: [&str; 2]) -> f64 {
        models
            .into_iter()
            .find_map(|model| pricing::price(provider, model, self.input()))
            .map_or(0.0, |price| {
                let cached = self.cached().min(self.input());
                (self.input() - cached) as f64 * price.input / 1e6
                    + cached as f64 * price.cached_input.unwrap_or(price.input) / 1e6
                    + self.output as f64 * price.output / 1e6
            })
    }
}

/// A call that is over.
pub struct Ended {
    pub provider: &'static str,
    /// The model asked for, and the one the provider says it used.
    pub asked: String,
    pub answered: String,
    pub personality_id: Option<String>,
    pub latency: std::time::Duration,
}

fn count(tokens: u64) -> i32 {
    i32::try_from(tokens).unwrap_or(i32::MAX)
}

/// Put a call on the books, behind the reply's back: neither its delay nor its
/// failure is the user's.
pub fn record(pool: PgPool, call: Ended, usage: &Usage) {
    let record = CallRecord {
        cost_usd: usage.cost(call.provider, [&call.answered, &call.asked]),
        input_tokens: count(usage.input()),
        output_tokens: count(usage.output),
        cached_tokens: count(usage.cached()),
        total_tokens: count(usage.tokens()),
        latency_ms: i32::try_from(call.latency.as_millis()).unwrap_or(i32::MAX),
        provider: call.provider,
        key_name: super::provider(call.provider).map_or("", |p| p.key_env),
        model: call.answered,
        personality_id: call.personality_id,
    };
    tokio::spawn(async move {
        if let Err(e) = models::record_call(&pool, &record).await {
            tracing::warn!(model = record.model, error = %e, "model usage not recorded");
        }
    });
}

/// Count a call that failed.
pub fn record_failure(pool: PgPool, provider: &'static str, model: String) {
    tokio::spawn(async move {
        if let Err(e) = models::record_failed_call(&pool, provider, &model).await {
            tracing::warn!(model, error = %e, "failed model call not recorded");
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn usage(value: Value) -> Usage {
        let mut usage = Usage::default();
        usage.note(&value);
        usage
    }

    #[test]
    fn the_cache_is_part_of_the_input_in_both_formats() {
        let anthropic = usage(json!({
            "input_tokens": 1_000, "cache_creation_input_tokens": 200,
            "cache_read_input_tokens": 8_000, "output_tokens": 500,
        }));
        assert_eq!((anthropic.input(), anthropic.cached()), (9_200, 8_000));
        assert_eq!(anthropic.tokens(), 9_700);
        // 1,200 at 3, 8,000 at 0.3 and 500 at 15 dollars a million.
        let cost = anthropic.cost("anthropic", ["claude-sonnet-4-6", ""]);
        assert!((cost - 0.0135).abs() < 1e-9, "{cost}");

        let openai = usage(json!({
            "prompt_tokens": 1_000, "completion_tokens": 100, "total_tokens": 1_100,
            "prompt_tokens_details": { "cached_tokens": 400 },
        }));
        assert_eq!((openai.input(), openai.cached()), (1_000, 400));
        assert_eq!(openai.tokens(), 1_100);
        // No cached price is known. The snapshot's name has none at all.
        let cost = openai.cost("openai", ["gpt-4o-2024-08-06", "gpt-4o"]);
        assert!((cost - 0.0035).abs() < 1e-9, "{cost}");
        assert_eq!(openai.cost("ollama", ["llama3.2", "llama3.2"]), 0.0);
    }

    #[test]
    fn long_prompts_have_their_own_price() {
        let cost = |input| {
            usage(json!({ "input_tokens": input, "output_tokens": 1_000 }))
                .cost("anthropic", ["claude-haiku-5-5", ""])
        };
        assert!((cost(100_000) - 0.0105).abs() < 1e-9);
        assert!((cost(200_000) - 0.1025).abs() < 1e-9);
    }
}
