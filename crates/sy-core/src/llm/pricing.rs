//! What the known models cost, in US dollars per million tokens.
//!
//! The table of the TS cost calculator, with the current Claude models. A
//! model that is not in it has no price here; it is never estimated.

/// Input, output and, where the provider lists one, cached input.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Price {
    pub input: f64,
    pub output: f64,
    pub cached_input: Option<f64>,
}

/// `(provider, model, input, output, cached input)`; a cached price of 0 means
/// none is known.
#[rustfmt::skip]
const PRICES: &[(&str, &str, f64, f64, f64)] = &[
    ("anthropic", "claude-fable-5-2", 8.0, 40.0, 0.2),
    ("anthropic", "claude-fable-5-1", 10.0, 50.0, 0.25),
    ("anthropic", "claude-fable-5", 10.0, 50.0, 1.0),
    ("anthropic", "claude-opus-5-6", 4.0, 20.0, 0.2),
    ("anthropic", "claude-opus-5-5", 4.0, 20.0, 0.2),
    ("anthropic", "claude-opus-5", 5.0, 25.0, 0.5),
    ("anthropic", "claude-opus-4-8", 5.0, 25.0, 0.5),
    ("anthropic", "claude-opus-4-7", 5.0, 25.0, 0.5),
    ("anthropic", "claude-opus-4-6", 5.0, 25.0, 0.5),
    ("anthropic", "claude-opus-4-5", 5.0, 25.0, 0.5),
    ("anthropic", "claude-sonnet-5-6", 2.0, 10.0, 0.1),
    ("anthropic", "claude-sonnet-5-5", 2.0, 10.0, 0.1),
    ("anthropic", "claude-sonnet-5", 2.0, 10.0, 0.2),
    ("anthropic", "claude-sonnet-4-6", 3.0, 15.0, 0.3),
    // Of prompts up to `LONG_PROMPT` tokens.
    ("anthropic", "claude-haiku-5-5", 0.1, 0.5, 0.01),
    ("anthropic", "claude-haiku-4-5", 1.0, 5.0, 0.1),
    ("openai", "gpt-4o", 2.5, 10.0, 0.0),
    ("openai", "gpt-4o-mini", 0.15, 0.6, 0.0),
    ("openai", "gpt-4-turbo", 10.0, 30.0, 0.0),
    ("openai", "o1", 15.0, 60.0, 0.0),
    ("openai", "o1-mini", 3.0, 12.0, 0.0),
    ("openai", "o3-mini", 1.1, 4.4, 0.0),
    ("openai", "o3", 10.0, 40.0, 0.0),
    ("opencode", "gpt-5.2", 1.75, 14.0, 0.0),
    ("opencode", "qwen3-coder", 0.45, 1.5, 0.0),
    ("opencode", "big-pickle", 0.0, 0.0, 0.0),
    ("deepseek", "deepseek-chat", 0.27, 1.1, 0.0),
    ("deepseek", "deepseek-coder", 0.14, 0.28, 0.0),
    ("deepseek", "deepseek-reasoner", 0.55, 2.19, 0.0),
    ("grok", "grok-3", 3.0, 15.0, 0.0),
    ("grok", "grok-3-mini", 0.3, 0.5, 0.0),
    ("grok", "grok-2-1212", 2.0, 10.0, 0.0),
    ("grok", "grok-2-vision-1212", 2.0, 10.0, 0.0),
    ("groq", "llama-3.3-70b-versatile", 0.59, 0.79, 0.0),
    ("groq", "llama-3.1-8b-instant", 0.05, 0.08, 0.0),
    ("groq", "mixtral-8x7b-32768", 0.24, 0.24, 0.0),
    ("groq", "gemma2-9b-it", 0.2, 0.2, 0.0),
    ("openrouter", "openai/gpt-4o", 2.5, 10.0, 0.0),
    ("openrouter", "openai/gpt-4o-mini", 0.15, 0.6, 0.0),
];

/// The model whose prices are for short prompts, how long those are, and how
/// many times as much a request with a longer one costs.
const LONG_PROMPT: (&str, u64, f64) = ("claude-haiku-5-5", 100_000, 5.0);

/// Anthropic lists some models with a release date (`claude-haiku-4-5-20251001`).
fn without_date(model: &str) -> &str {
    match model.rsplit_once('-') {
        Some((name, date)) if date.len() == 8 && date.bytes().all(|b| b.is_ascii_digit()) => name,
        _ => model,
    }
}

/// The prices of a request with that many tokens in its prompt.
pub fn price(provider: &str, model: &str, prompt_tokens: u64) -> Option<Price> {
    let model = without_date(model);
    let (long_model, above, times) = LONG_PROMPT;
    let times = if model == long_model && prompt_tokens > above {
        times
    } else {
        1.0
    };
    PRICES
        .iter()
        .find(|(p, m, ..)| *p == provider && *m == model)
        .map(|&(_, _, input, output, cached)| Price {
            input: input * times,
            output: output * times,
            cached_input: (cached > 0.0).then_some(cached * times),
        })
}

/// The provider that sells a model of this name.
pub fn provider_of(model: &str) -> Option<&'static str> {
    let model = without_date(model);
    PRICES
        .iter()
        .find(|(_, m, ..)| *m == model)
        .map(|(provider, ..)| *provider)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dated_names_find_their_model_and_unknown_ones_have_no_price() {
        let haiku = price("anthropic", "claude-haiku-4-5-20251001", 0).unwrap();
        assert_eq!((haiku.input, haiku.output), (1.0, 5.0));
        assert_eq!(haiku.cached_input, Some(0.1));
        assert_eq!(price("openai", "gpt-4o", 0).unwrap().cached_input, None);
        assert_eq!(price("openai", "gpt-99", 0), None);
        assert_eq!(price("hoosh", "gpt-4o", 0), None);
    }

    #[test]
    fn a_name_belongs_to_a_provider_only_when_it_is_known_exactly() {
        assert_eq!(provider_of("claude-opus-5-6"), Some("anthropic"));
        assert_eq!(provider_of("gpt-4o"), Some("openai"));
        // A local fine-tune is not Anthropic's because of its name.
        assert_eq!(provider_of("my-claude-distill:7b"), None);
    }
}
