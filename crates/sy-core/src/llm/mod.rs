//! Which provider and model answer a chat, and how they are called.
//!
//! Provider keys and addresses live in the process environment and can change
//! while the server runs (`routes/admin_settings.rs`), so they are read for
//! every request.

pub mod call;
pub mod guardrail;
pub mod pricing;
pub mod prompt;
pub mod stream;
pub mod usage;

use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde_json::{Value, json};
use sqlx::PgPool;

use crate::db::models as model_db;
use crate::types::config::env_value;

/// Most tokens an Anthropic reply may take (the TS `maxTokens` default); the
/// OpenAI-compatible APIs apply their own when it is left out.
pub const MAX_OUTPUT_TOKENS: u32 = 16_384;

/// Longest provider error text passed on to the client.
const MAX_ERROR_CHARS: usize = 500;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Wire {
    Anthropic,
    /// `chat/completions`, as OpenAI and everything compatible with it.
    OpenAi,
    /// Known to the dashboard; sy-core has no adapter for its API.
    NotSupported,
}

#[derive(Debug)]
pub struct Provider {
    pub id: &'static str,
    wire: Wire,
    /// Environment variables holding the address; the first one set wins.
    base_env: &'static [&'static str],
    base_default: &'static str,
    /// From the address to the API: the ones configured as a bare host have
    /// it here, the others carry it in the address.
    api_path: &'static str,
    key_env: &'static str,
    /// Without its key the provider cannot be used.
    key_required: bool,
    /// Runs on the operator's own machines, free of charge.
    pub local: bool,
}

const fn cloud(
    id: &'static str,
    base_env: &'static [&'static str],
    base_default: &'static str,
    key_env: &'static str,
) -> Provider {
    Provider {
        id,
        wire: Wire::OpenAi,
        base_env,
        base_default,
        api_path: "",
        key_env,
        key_required: true,
        local: false,
    }
}

const fn local(
    id: &'static str,
    base_env: &'static [&'static str],
    base_default: &'static str,
    api_path: &'static str,
) -> Provider {
    Provider {
        id,
        wire: Wire::OpenAi,
        base_env,
        base_default,
        api_path,
        key_env: "",
        key_required: false,
        local: true,
    }
}

const fn not_supported(id: &'static str) -> Provider {
    Provider {
        wire: Wire::NotSupported,
        ..cloud(id, &[], "", "")
    }
}

/// The providers a model can be chosen from, those of the TS gateway. The
/// AGNOS gateway is `hoosh`.
pub static PROVIDERS: &[Provider] = &[
    Provider {
        wire: Wire::Anthropic,
        api_path: "/v1",
        ..cloud(
            "anthropic",
            &["ANTHROPIC_BASE_URL"],
            "https://api.anthropic.com",
            "ANTHROPIC_API_KEY",
        )
    },
    cloud(
        "openai",
        &["OPENAI_BASE_URL"],
        "https://api.openai.com/v1",
        "OPENAI_API_KEY",
    ),
    cloud(
        "deepseek",
        &["DEEPSEEK_BASE_URL"],
        "https://api.deepseek.com",
        "DEEPSEEK_API_KEY",
    ),
    cloud(
        "mistral",
        &["MISTRAL_BASE_URL"],
        "https://api.mistral.ai/v1",
        "MISTRAL_API_KEY",
    ),
    cloud(
        "grok",
        &["XAI_BASE_URL"],
        "https://api.x.ai/v1",
        "XAI_API_KEY",
    ),
    cloud(
        "groq",
        &["GROQ_BASE_URL"],
        "https://api.groq.com/openai/v1",
        "GROQ_API_KEY",
    ),
    cloud(
        "openrouter",
        &["OPENROUTER_BASE_URL"],
        "https://openrouter.ai/api/v1",
        "OPENROUTER_API_KEY",
    ),
    cloud(
        "opencode",
        &[],
        "https://opencode.ai/zen/v1",
        "OPENCODE_API_KEY",
    ),
    not_supported("gemini"),
    not_supported("letta"),
    local(
        "ollama",
        &["OLLAMA_HOST", "OLLAMA_URL"],
        "http://localhost:11434",
        "/v1",
    ),
    local(
        "lmstudio",
        &["LMSTUDIO_BASE_URL"],
        "http://localhost:1234/v1",
        "",
    ),
    local(
        "localai",
        &["LOCALAI_BASE_URL"],
        "http://localhost:8080/v1",
        "",
    ),
    Provider {
        api_path: "/v1",
        key_required: false,
        ..cloud(
            "hoosh",
            &["HOOSH_URL", "AGNOS_GATEWAY_URL"],
            "http://127.0.0.1:8088",
            "AGNOS_GATEWAY_API_KEY",
        )
    },
];

pub fn provider(id: &str) -> Option<&'static Provider> {
    PROVIDERS.iter().find(|p| p.id == id)
}

impl Provider {
    fn configured_base(&self) -> Option<String> {
        self.base_env.iter().find_map(|name| env_value(name))
    }

    /// The address without a path, where the provider has an API of its own
    /// next to the chat one.
    pub fn base_url(&self) -> String {
        self.configured_base()
            .unwrap_or_else(|| self.base_default.to_string())
            .trim_end_matches('/')
            .to_string()
    }

    fn key(&self) -> Option<String> {
        env_value(self.key_env)
    }

    /// Whether it needs a key; the others are local or the AGNOS gateway.
    pub fn key_required(&self) -> bool {
        self.key_required
    }

    /// Whether the operator set this provider up.
    pub fn is_configured(&self) -> bool {
        self.wire != Wire::NotSupported
            && if self.key_required {
                self.key().is_some()
            } else {
                self.configured_base().is_some() || self.key().is_some()
            }
    }

    /// Whether a request can be made at all: a local address has a default, a
    /// missing key has not.
    pub fn check(&self) -> Result<(), LlmError> {
        if self.wire == Wire::NotSupported {
            return Err(LlmError::NotSupported(self.id));
        }
        if self.key_required && self.key().is_none() {
            return Err(LlmError::NotConfigured {
                provider: self.id,
                key_env: self.key_env,
            });
        }
        Ok(())
    }

    fn authorize(&self, request: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        match (self.wire, self.key()) {
            (Wire::Anthropic, key) => request
                .header("x-api-key", key.unwrap_or_default())
                .header("anthropic-version", "2023-06-01"),
            (_, Some(key)) => request.bearer_auth(key),
            (_, None) => request,
        }
    }

    /// A request for the provider's model list.
    pub fn models_request(&self) -> reqwest::RequestBuilder {
        // Anthropic lists 20 models unless asked for more.
        let all = if self.wire == Wire::Anthropic {
            "?limit=1000"
        } else {
            ""
        };
        let url = format!("{}{}/models{all}", self.base_url(), self.api_path);
        self.authorize(crate::net::client().get(url))
    }
}

#[derive(Debug, thiserror::Error)]
pub enum LlmError {
    #[error("Unknown provider: {0}")]
    UnknownProvider(String),
    #[error("The default model stored for {0} names no model: choose it again")]
    IncompleteChoice(String),
    #[error("Provider {0} is not supported by this server yet")]
    NotSupported(&'static str),
    #[error("Provider {provider} is not configured: {key_env} is not set")]
    NotConfigured {
        provider: &'static str,
        key_env: &'static str,
    },
    #[error("{0}")]
    Upstream(String),
    #[error("Message blocked: content policy violation")]
    BlockedPrompt,
    #[error("Response blocked: content policy violation")]
    BlockedReply,
    #[error(
        "The content guardrails cannot be applied: {0}. Correct the block list in the security \
         settings or of the personality"
    )]
    Guardrails(String),
    #[error("Database error: {0}")]
    Storage(#[from] sqlx::Error),
}

impl LlmError {
    pub fn status(&self) -> StatusCode {
        match self {
            Self::UnknownProvider(_)
            | Self::IncompleteChoice(_)
            | Self::BlockedPrompt
            | Self::BlockedReply => StatusCode::BAD_REQUEST,
            Self::NotSupported(_) => StatusCode::NOT_IMPLEMENTED,
            Self::NotConfigured { .. } | Self::Guardrails(_) => StatusCode::SERVICE_UNAVAILABLE,
            Self::Upstream(_) => StatusCode::BAD_GATEWAY,
            Self::Storage(_) => StatusCode::INTERNAL_SERVER_ERROR,
        }
    }
}

impl IntoResponse for LlmError {
    fn into_response(self) -> Response {
        (self.status(), Json(json!({ "error": self.to_string() }))).into_response()
    }
}

/// The model that answers a request.
#[derive(Debug, Clone)]
pub struct Target {
    pub provider: &'static Provider,
    pub model: String,
}

impl Target {
    pub fn new(provider_id: &str, model: &str) -> Result<Self, LlmError> {
        let provider = provider(provider_id)
            .ok_or_else(|| LlmError::UnknownProvider(provider_id.to_string()))?;
        Ok(Self {
            provider,
            model: model.to_string(),
        })
    }

    /// The completion request. It has no total time limit: a reply may take
    /// long as long as it keeps coming, and the client bounds the silence.
    fn request(
        &self,
        messages: &[Value],
        stream: bool,
    ) -> Result<reqwest::RequestBuilder, LlmError> {
        self.provider.check()?;
        let base = format!("{}{}", self.provider.base_url(), self.provider.api_path);
        let (url, body) = if self.provider.wire == Wire::Anthropic {
            // System messages are a parameter of their own there.
            let (system, messages): (Vec<&Value>, Vec<&Value>) =
                messages.iter().partition(|m| m["role"] == "system");
            let system: Vec<&str> = system
                .iter()
                .filter_map(|m| m["content"].as_str())
                .collect();
            let mut body = json!({
                "model": self.model,
                "max_tokens": MAX_OUTPUT_TOKENS,
                "messages": messages,
                "stream": stream,
            });
            if !system.is_empty() {
                body["system"] = system.join("\n\n").into();
            }
            (format!("{base}/messages"), body)
        } else {
            let mut body = json!({
                "model": self.model,
                "messages": messages,
                "stream": stream,
            });
            if stream {
                // Without it the token usage of a stream is not reported.
                body["stream_options"] = json!({ "include_usage": true });
            }
            (format!("{base}/chat/completions"), body)
        };
        Ok(self
            .provider
            .authorize(crate::net::client().post(url))
            .json(&body))
    }

    /// Ask for a completion; an error status of the provider is an error. The
    /// messages are sent as they are: it is a [`call::Call`] that checks them.
    async fn send(&self, messages: &[Value], stream: bool) -> Result<reqwest::Response, LlmError> {
        let id = self.provider.id;
        let response = self.request(messages, stream)?.send().await.map_err(|e| {
            LlmError::Upstream(format!("Failed to reach {id}: {}", e.without_url()))
        })?;
        let status = response.status();
        if !status.is_success() {
            let text = response.text().await.unwrap_or_default();
            let text: String = text.chars().take(MAX_ERROR_CHARS).collect();
            return Err(LlmError::Upstream(format!(
                "{id} error ({}): {text}",
                status.as_u16()
            )));
        }
        Ok(response)
    }
}

/// Ask for a reply in one piece; the provider's own answer.
pub async fn ask(
    caller: call::Caller,
    target: &Target,
    mut messages: Vec<Value>,
) -> Result<Value, LlmError> {
    let call = call::Call::begin(caller, target, &mut messages).await?;
    let answer = async {
        let response = target.send(&messages, false).await?;
        response.json::<Value>().await.map_err(|e| {
            let id = target.provider.id;
            LlmError::Upstream(format!("Unreadable answer from {id}: {}", reason(e)))
        })
    };
    match answer.await {
        Ok(mut answer) => {
            call.answered_with(&mut answer)?;
            Ok(answer)
        }
        Err(e) => {
            call.failed();
            Err(e)
        }
    }
}

/// Why a request failed: what reqwest says, without the address, and the cause
/// underneath it ("Connection refused"), which it leaves out.
pub fn reason(e: reqwest::Error) -> String {
    let e = e.without_url();
    let mut cause = std::error::Error::source(&e);
    while let Some(deeper) = cause.and_then(std::error::Error::source) {
        cause = Some(deeper);
    }
    match cause {
        Some(cause) => format!("{e}: {cause}"),
        None => e.to_string(),
    }
}

/// What the environment alone selects.
fn environment_default() -> (&'static str, &'static str) {
    if env_value("ANTHROPIC_API_KEY").is_some() {
        ("anthropic", "claude-sonnet-4-6")
    } else if env_value("OPENAI_API_KEY").is_some() {
        ("openai", "gpt-4o")
    } else {
        ("hoosh", "default")
    }
}

/// The model of a personality's `default_model` column (`{provider, model}`).
fn personality_choice(default_model: Option<&Value>) -> Result<Option<Target>, LlmError> {
    let field = |name| {
        default_model
            .and_then(|m| m.get(name))
            .and_then(Value::as_str)
            .filter(|v| !v.is_empty())
    };
    match (field("provider"), field("model")) {
        (Some(provider), Some(model)) => Target::new(provider, model).map(Some),
        // Pinned to a provider, but not to a model: another provider must not
        // get the conversation instead.
        (Some(provider), None) => Err(LlmError::IncompleteChoice(provider.to_string())),
        (None, _) => Ok(None),
    }
}

/// Choose the model: the one asked for, else the personality's, else the one
/// chosen on the dashboard, else what the environment offers.
///
/// `requested` is `provider/model`, or a bare model name. A bare name goes to
/// the provider known to sell it if that one is configured, and otherwise to
/// the provider that would have answered without it. A local provider keeps
/// every bare name: Ollama has a `deepseek-coder` as well, and a conversation
/// meant to stay on this machine must not leave it over a name.
pub async fn resolve(
    pool: Option<&PgPool>,
    requested: Option<&str>,
    personality_default: Option<&Value>,
) -> Result<Target, LlmError> {
    let requested = requested.map(str::trim).filter(|m| !m.is_empty());
    if let Some((prefix, model)) = requested.and_then(|name| name.split_once('/'))
        && let Some(provider) = provider(prefix)
        && !model.is_empty()
    {
        return Ok(Target {
            provider,
            model: model.to_string(),
        });
    }
    let mut target = match personality_choice(personality_default)? {
        Some(target) => target,
        None => {
            let (provider, model) = default_choice(pool).await?;
            Target::new(&provider, &model)?
        }
    };
    if let Some(name) = requested {
        if !target.provider.local
            && let Some(seller) = pricing::provider_of(name).and_then(provider)
            && seller.is_configured()
        {
            target.provider = seller;
        }
        target.model = name.to_string();
    }
    Ok(target)
}

/// Provider and model used when neither the request nor the personality names
/// one. The stored provider may be one this server does not know.
pub async fn default_choice(pool: Option<&PgPool>) -> Result<(String, String), sqlx::Error> {
    let stored = match pool {
        Some(pool) => model_db::get_default_model(pool).await?,
        None => None,
    };
    Ok(stored.unwrap_or_else(|| {
        let (provider, model) = environment_default();
        (provider.to_string(), model.to_string())
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn completion_requests_have_no_total_time_limit() {
        let target = Target::new("ollama", "llama3.2").unwrap();
        let request = target.request(&[], true).unwrap().build().unwrap();
        assert!(request.timeout().is_none());
    }

    #[test]
    fn anthropic_takes_system_messages_apart_and_openai_reports_usage() {
        let messages = [
            json!({"role": "system", "content": "be brief"}),
            json!({"role": "user", "content": "hi"}),
        ];
        let body = |request: reqwest::RequestBuilder| -> Value {
            let request = request.build().unwrap();
            serde_json::from_slice(request.body().unwrap().as_bytes().unwrap()).unwrap()
        };
        // An unkeyed provider of the same wire format.
        let anthropic = Provider {
            key_required: false,
            api_path: "/v1",
            wire: Wire::Anthropic,
            ..cloud("test", &[], "http://127.0.0.1:1", "")
        };
        let target = Target {
            provider: Box::leak(Box::new(anthropic)),
            model: "m".into(),
        };
        let sent = body(target.request(&messages, true).unwrap());
        assert_eq!(sent["system"], "be brief");
        assert_eq!(sent["messages"], json!([{"role": "user", "content": "hi"}]));
        assert_eq!(sent["max_tokens"], MAX_OUTPUT_TOKENS);

        let target = Target::new("ollama", "llama3.2").unwrap();
        let sent = body(target.request(&messages, true).unwrap());
        assert_eq!(sent["messages"].as_array().unwrap().len(), 2);
        assert_eq!(sent["stream_options"], json!({"include_usage": true}));
        let sent = body(target.request(&messages, false).unwrap());
        assert!(sent.get("stream_options").is_none());
    }

    #[test]
    fn a_personality_pinned_to_a_provider_never_loses_the_pin() {
        assert!(personality_choice(None).unwrap().is_none());
        assert!(personality_choice(Some(&Value::Null)).unwrap().is_none());
        assert!(personality_choice(Some(&json!({}))).unwrap().is_none());
        let pinned = json!({"provider": "ollama", "model": "llama3.2"});
        let target = personality_choice(Some(&pinned)).unwrap().unwrap();
        assert_eq!(
            (target.provider.id, target.model.as_str()),
            ("ollama", "llama3.2")
        );
        assert!(matches!(
            personality_choice(Some(&json!({"provider": "ollama"}))),
            Err(LlmError::IncompleteChoice(_))
        ));
        assert!(matches!(
            personality_choice(Some(&json!({"provider": "nope", "model": "x"}))),
            Err(LlmError::UnknownProvider(_))
        ));
    }

    #[test]
    fn providers_without_an_adapter_say_so() {
        let error = Target::new("gemini", "gemini-2.5-pro")
            .unwrap()
            .request(&[], true)
            .unwrap_err();
        assert_eq!(error.status(), StatusCode::NOT_IMPLEMENTED);
    }
}
