//! A message that is sent through an integration (the TS adapters'
//! `sendMessage`). What becomes of it depends on the platform: a mail, a
//! tweet, a comment, a task, an issue, a page or an event.

use axum::http::StatusCode;
use serde_json::Value;

use super::access::Account;
use super::upstream::{Refusal, refuse};

pub struct Message<'a> {
    /// Where it goes: an address, an issue, a calendar, a project, …
    pub chat_id: &'a str,
    pub text: &'a str,
    pub metadata: &'a Value,
}

impl<'a> Message<'a> {
    /// The place named, else the one configured as the integration's `field`.
    pub fn place(&self, account: &'a Account, field: &str) -> Option<&'a str> {
        Some(self.chat_id)
            .filter(|id| !id.is_empty())
            .or_else(|| account.credential(&[field]))
    }

    pub fn detail(&self, field: &str) -> Option<&'a str> {
        self.metadata[field].as_str().filter(|v| !v.is_empty())
    }
}

/// The id of what the platform created.
pub fn created_id(answer: &Value, pointer: &str) -> Result<String, Refusal> {
    match answer.pointer(pointer) {
        Some(Value::String(id)) => Ok(id.clone()),
        Some(Value::Number(id)) => Ok(id.to_string()),
        _ => Err(refuse(
            StatusCode::BAD_GATEWAY,
            "The upstream API did not say what it created",
        )),
    }
}
