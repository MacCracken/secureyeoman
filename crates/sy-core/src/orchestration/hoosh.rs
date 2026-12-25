//! Hoosh delegate — real LLM delegation via the AGNOS LLM Gateway.
//!
//! Sends agent tasks to the Hoosh `/v1/chat/completions` endpoint
//! and returns the assistant response. This replaces EchoDelegate
//! for production use.

use crate::llm::call::{Call, Caller};
use crate::llm::{LlmError, Target};
use crate::orchestration::delegation::{
    AgentDelegate, DelegationError, DelegationParams, DelegationResult, MAX_TIMEOUT_MS,
};
use crate::types::config::env_value;

/// Completion limit for a delegation without a budget.
const DEFAULT_COMPLETION_TOKENS: u32 = 4096;
/// A budget covers a whole delegation and may be far above what a model accepts
/// as one completion's limit; the TS gateway asked for 16384 at most.
const MAX_COMPLETION_TOKENS: u32 = 16_384;

/// LLM delegation via the Hoosh/AGNOS gateway.
pub struct HooshDelegate {
    client: reqwest::Client,
    base_url: String,
    api_key: Option<String>,
    default_model: String,
    /// See [`AgentDelegate::attach`].
    pool: Option<sqlx::PgPool>,
}

impl HooshDelegate {
    /// Create from environment variables.
    ///
    /// Reads: `HOOSH_URL` or `AGNOS_GATEWAY_URL` (default `http://127.0.0.1:8088`),
    /// `AGNOS_GATEWAY_API_KEY`, `DEFAULT_MODEL` (default `gpt-4o`).
    pub fn from_env() -> Self {
        let base_url = env_value("HOOSH_URL")
            .or_else(|| env_value("AGNOS_GATEWAY_URL"))
            .unwrap_or_else(|| "http://127.0.0.1:8088".to_string());
        let api_key = env_value("AGNOS_GATEWAY_API_KEY");
        let default_model = env_value("DEFAULT_MODEL").unwrap_or_else(|| "gpt-4o".to_string());

        Self {
            client: crate::net::client(),
            base_url,
            api_key,
            default_model,
            pool: None,
        }
    }

    pub fn new(base_url: String, api_key: Option<String>, default_model: String) -> Self {
        Self {
            client: crate::net::client(),
            base_url,
            api_key,
            default_model,
            pool: None,
        }
    }
}

/// The chat for a delegation, composed as the TS gateway did: the profile's
/// prompt, then the context and the task.
fn messages(params: &DelegationParams) -> [serde_json::Value; 2] {
    let system = params
        .system_prompt
        .clone()
        .unwrap_or_else(|| format!("You are agent '{}'.", params.profile));
    let user = match params.context.as_deref() {
        Some(context) if !context.is_empty() => {
            format!("Context:\n{context}\n\nTask:\n{}", params.task)
        }
        _ => params.task.clone(),
    };
    [
        serde_json::json!({ "role": "system", "content": system }),
        serde_json::json!({ "role": "user", "content": user }),
    ]
}

impl AgentDelegate for HooshDelegate {
    fn attach(&mut self, pool: &sqlx::PgPool) {
        self.pool = Some(pool.clone());
    }

    async fn delegate(
        &self,
        params: DelegationParams,
    ) -> Result<DelegationResult, DelegationError> {
        let failed = |e: LlmError| DelegationError::Failed(e.to_string());
        let Some(pool) = self.pool.clone() else {
            return Err(DelegationError::Failed(
                "no database to read the content guardrails from".into(),
            ));
        };
        let model = params
            .model_override
            .as_deref()
            .unwrap_or(&self.default_model);
        let target = Target::new("hoosh", model).map_err(failed)?;
        let mut messages = messages(&params);
        let call = Call::begin(Caller::agent(pool), &target, &mut messages)
            .await
            .map_err(failed)?;
        let mut answer = match self.ask(model, &messages, params.max_token_budget).await {
            Ok(answer) => answer,
            Err(e) => {
                call.failed();
                return Err(e);
            }
        };
        let usage = call.answered_with(&mut answer).map_err(failed)?;
        let tokens = |count: u64| u32::try_from(count).unwrap_or(u32::MAX);
        Ok(DelegationResult {
            id: uuid::Uuid::now_v7().to_string(),
            result: answer["choices"][0]["message"]["content"]
                .as_str()
                .unwrap_or_default()
                .to_string(),
            tokens_used: tokens(usage.tokens()),
            prompt_tokens: tokens(usage.input()),
            success: true,
            error: None,
        })
    }
}

impl HooshDelegate {
    /// The gateway's answer.
    async fn ask(
        &self,
        model: &str,
        messages: &[serde_json::Value],
        max_token_budget: Option<u32>,
    ) -> Result<serde_json::Value, DelegationError> {
        let mut req = self
            .client
            .post(format!("{}/v1/chat/completions", self.base_url))
            .json(&serde_json::json!({
                "model": model,
                "messages": messages,
                "max_tokens": max_token_budget
                    .unwrap_or(DEFAULT_COMPLETION_TOKENS)
                    .clamp(1, MAX_COMPLETION_TOKENS),
                "stream": false,
            }))
            // A caller with a shorter limit drops the request itself.
            .timeout(std::time::Duration::from_millis(MAX_TIMEOUT_MS.into()));

        if let Some(ref key) = self.api_key {
            req = req.bearer_auth(key);
        }

        let resp = req
            .send()
            .await
            .map_err(|e| DelegationError::Failed(format!("Hoosh request failed: {e}")))?;

        if !resp.status().is_success() {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            return Err(DelegationError::Failed(format!(
                "Hoosh returned {status}: {body}"
            )));
        }

        let answer: serde_json::Value = resp
            .json()
            .await
            .map_err(|e| DelegationError::Failed(format!("failed to parse Hoosh response: {e}")))?;
        // A gateway can report a failure in a 200 answer.
        if !answer["choices"].is_array() {
            let start: String = answer.to_string().chars().take(500).collect();
            return Err(DelegationError::Failed(format!(
                "Hoosh sent no completion: {start}"
            )));
        }
        Ok(answer)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn from_env_defaults() {
        let delegate = HooshDelegate::from_env();
        assert!(
            delegate.base_url.contains("8088")
                || delegate.base_url.contains("hoosh")
                || !delegate.base_url.is_empty()
        );
        assert!(!delegate.default_model.is_empty());
    }

    #[test]
    fn new_with_params() {
        let delegate = HooshDelegate::new(
            "http://localhost:9999".into(),
            Some("key".into()),
            "gpt-4o-mini".into(),
        );
        assert_eq!(delegate.base_url, "http://localhost:9999");
        assert_eq!(delegate.default_model, "gpt-4o-mini");
    }
}
