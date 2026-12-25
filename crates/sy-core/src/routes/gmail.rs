//! Gmail proxy routes — Gmail API v1.
//!
//! Credentials: an OAuth access token from the integration config
//! (`accessToken`) or from `GMAIL_OAUTH_TOKEN`.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::integrations::access::{self, AccessMode, Account};
use crate::integrations::message::{Message, created_id};
use crate::integrations::upstream::{Refusal, Upstream, missing, refuse, set};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/gmail/profile", get(profile))
        .route("/api/v1/gmail/messages", get(list_messages))
        .route("/api/v1/gmail/messages/{messageId}", get(get_message))
        .route("/api/v1/gmail/threads/{threadId}", get(get_thread))
        .route("/api/v1/gmail/messages/send", post(send_message))
        .route("/api/v1/gmail/send", post(send_message))
        .route("/api/v1/gmail/drafts", post(create_draft))
        .route("/api/v1/gmail/labels", get(list_labels))
        // Path parameters go into upstream API paths.
        .route_layer(axum::middleware::from_fn(
            crate::net::reject_unsafe_path_params,
        ))
}

fn api(account: &Account) -> Result<Upstream, Refusal> {
    let token = account.require(&["accessToken"])?;
    Ok(Upstream::at(
        "SY_GMAIL_API_URL",
        "https://gmail.googleapis.com/gmail/v1/users/me",
    )
    .bearer(token))
}

/// Ask Gmail whose mailbox the account reads.
pub(crate) async fn check(account: &Account) -> Result<(), Refusal> {
    api(account)?.get(&["profile"], &[]).await.map(drop)
}

/// Mail the text to the address `chat_id`.
pub(crate) async fn send(account: &Account, message: &Message<'_>) -> Result<String, Refusal> {
    if account.config["enableSend"] == false {
        return Err(refuse(
            StatusCode::FORBIDDEN,
            "Sending is turned off for this Gmail integration",
        ));
    }
    let detail = |field| message.detail(field).map(String::from);
    let mail = Mail {
        to: Some(message.chat_id.to_string()),
        subject: detail("subject").or(Some("Message from SecureYeoman".into())),
        body: Some(message.text.to_string()),
        cc: None,
        bcc: None,
        thread_id: detail("threadId"),
        in_reply_to: detail("inReplyTo"),
        references: detail("references"),
    };
    let sent = api(account)?
        .post(&["messages", "send"], &mail.into_message()?)
        .await?;
    created_id(&sent, "/id")
}

async fn reader(state: &AppState) -> Result<Upstream, Refusal> {
    api(&access::account(state, "gmail").await?)
}

async fn profile(State(state): State<AppState>) -> Result<Json<Value>, Refusal> {
    let account = access::account(&state, "gmail").await?;
    let mut profile = api(&account)?.get(&["profile"], &[]).await?;
    if let Some(address) = profile.get("emailAddress").cloned() {
        profile["email"] = address;
    }
    Ok(Json(account.describe(profile)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MessagesQuery {
    q: Option<String>,
    max_results: Option<String>,
    page_token: Option<String>,
    /// Comma-separated.
    label_ids: Option<String>,
}

async fn list_messages(
    State(state): State<AppState>,
    Query(q): Query<MessagesQuery>,
) -> Result<Json<Value>, Refusal> {
    let mut query = vec![
        ("q", q.q.as_deref()),
        ("maxResults", q.max_results.as_deref()),
        ("pageToken", q.page_token.as_deref()),
    ];
    // Gmail takes one `labelIds` parameter per label.
    let labels = q.label_ids.unwrap_or_default();
    query.extend(
        labels
            .split(',')
            .map(|label| ("labelIds", Some(label.trim()))),
    );
    let gmail = reader(&state).await?;
    gmail.get(&["messages"], &query).await.map(Json)
}

#[derive(Deserialize)]
struct MessageQuery {
    format: Option<String>,
}

async fn get_message(
    State(state): State<AppState>,
    Path(message_id): Path<String>,
    Query(q): Query<MessageQuery>,
) -> Result<Json<Value>, Refusal> {
    let format = q.format.as_deref().unwrap_or("full");
    let gmail = reader(&state).await?;
    gmail
        .get(&["messages", &message_id], &[("format", Some(format))])
        .await
        .map(Json)
}

async fn get_thread(
    State(state): State<AppState>,
    Path(thread_id): Path<String>,
) -> Result<Json<Value>, Refusal> {
    let gmail = reader(&state).await?;
    gmail
        .get(&["threads", &thread_id], &[("format", Some("full"))])
        .await
        .map(Json)
}

async fn list_labels(State(state): State<AppState>) -> Result<Json<Value>, Refusal> {
    let gmail = reader(&state).await?;
    gmail.get(&["labels"], &[]).await.map(Json)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Mail {
    to: Option<String>,
    subject: Option<String>,
    body: Option<String>,
    cc: Option<String>,
    bcc: Option<String>,
    thread_id: Option<String>,
    in_reply_to: Option<String>,
    references: Option<String>,
}

async fn send_message(
    State(state): State<AppState>,
    Json(mail): Json<Mail>,
) -> Result<(StatusCode, Json<Value>), Refusal> {
    let account = access::account(&state, "gmail").await?;
    if account.mode != AccessMode::Auto {
        return Err(refuse(
            StatusCode::FORBIDDEN,
            format!(
                "Gmail mode is '{}' — sending emails directly is not permitted. {}",
                account.mode.as_str(),
                if account.mode == AccessMode::Draft {
                    "Use gmail_compose_draft to create a draft for human review."
                } else {
                    "The personality may only read messages."
                }
            ),
        ));
    }
    let message = mail.into_message()?;
    let sent = api(&account)?.post(&["messages", "send"], &message).await?;
    Ok((StatusCode::CREATED, Json(sent)))
}

async fn create_draft(
    State(state): State<AppState>,
    Json(mail): Json<Mail>,
) -> Result<(StatusCode, Json<Value>), Refusal> {
    let account = access::account(&state, "gmail").await?;
    if account.mode == AccessMode::Suggest {
        return Err(refuse(
            StatusCode::FORBIDDEN,
            "Gmail mode is 'suggest' — composing drafts is not permitted. The personality may only \
             read messages.",
        ));
    }
    let draft = json!({ "message": mail.into_message()? });
    let created = api(&account)?.post(&["drafts"], &draft).await?;
    Ok((StatusCode::CREATED, Json(created)))
}

impl Mail {
    /// The Gmail `Message` resource: the mail as base64url RFC 5322 text, in
    /// the thread it belongs to. Gmail fills in the sender itself.
    fn into_message(self) -> Result<Value, Refusal> {
        let to = self
            .to
            .filter(|to| !to.is_empty())
            .ok_or_else(|| missing("to"))?;
        let subject = self.subject.ok_or_else(|| missing("subject"))?;
        let body = self.body.ok_or_else(|| missing("body"))?;
        let headers = [
            ("To", Some(to)),
            ("Cc", self.cc),
            ("Bcc", self.bcc),
            ("Subject", Some(subject)),
            ("In-Reply-To", self.in_reply_to),
            ("References", self.references),
        ];
        let mut raw = String::new();
        for (name, value) in headers {
            let Some(value) = value.filter(|v| !v.is_empty()) else {
                continue;
            };
            // A line break would start a header of the caller's choosing, a
            // hidden `Bcc` for one.
            if value.chars().any(char::is_control) {
                return Err(refuse(
                    StatusCode::BAD_REQUEST,
                    format!("{name} must be a single line of text"),
                ));
            }
            let value = if name == "Subject" {
                encoded_words(&value)
            } else {
                value
            };
            raw.push_str(&format!("{name}: {value}\r\n"));
        }
        raw.push_str(
            "MIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\
             Content-Transfer-Encoding: 8bit\r\n\r\n",
        );
        raw.push_str(&body);
        let mut message = json!({ "raw": URL_SAFE_NO_PAD.encode(raw) });
        set(&mut message, "threadId", self.thread_id);
        Ok(message)
    }
}

/// Header text as RFC 2047 encoded words when it is not plain ASCII, folded
/// so that no word exceeds the 75 characters allowed.
fn encoded_words(text: &str) -> String {
    if text.is_ascii() {
        return text.to_string();
    }
    let mut words: Vec<String> = vec![String::new()];
    for c in text.chars() {
        // 45 bytes are 60 characters of base64, plus 12 of `=?UTF-8?B??=`.
        if words.last().is_some_and(|w| w.len() + c.len_utf8() > 45) {
            words.push(String::new());
        }
        if let Some(word) = words.last_mut() {
            word.push(c);
        }
    }
    words
        .iter()
        .map(|word| format!("=?UTF-8?B?{}?=", STANDARD.encode(word)))
        .collect::<Vec<_>>()
        .join("\r\n ")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mail(fields: Value) -> Result<(Value, String), String> {
        let mail: Mail = serde_json::from_value(fields).unwrap();
        let message = mail
            .into_message()
            .map_err(|(_, Json(body))| body["error"].as_str().unwrap().to_string())?;
        let raw = URL_SAFE_NO_PAD
            .decode(message["raw"].as_str().unwrap())
            .unwrap();
        Ok((message, String::from_utf8(raw).unwrap()))
    }

    #[test]
    fn a_mail_becomes_an_rfc_5322_message_in_its_thread() {
        let (message, raw) = mail(json!({
            "to": "a@example.com, b@example.com",
            "subject": "Hello",
            "body": "Grüße\nBob",
            "cc": "c@example.com",
            "bcc": "d@example.com",
            "threadId": "t-1",
            "inReplyTo": "<1@example.com>",
            "references": "<0@example.com> <1@example.com>",
        }))
        .unwrap();
        assert_eq!(message["threadId"], "t-1");
        assert_eq!(
            raw,
            "To: a@example.com, b@example.com\r\nCc: c@example.com\r\nBcc: d@example.com\r\n\
             Subject: Hello\r\nIn-Reply-To: <1@example.com>\r\n\
             References: <0@example.com> <1@example.com>\r\nMIME-Version: 1.0\r\n\
             Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n\
             Grüße\nBob"
        );
    }

    #[test]
    fn no_header_can_be_smuggled_into_a_mail() {
        for field in ["to", "subject", "cc", "bcc", "inReplyTo", "references"] {
            for payload in [
                "x\r\nBcc: spy@evil.example",
                "x\nBcc: spy@evil.example",
                "x\0",
            ] {
                let mut fields = json!({"to": "a@example.com", "subject": "s", "body": "b"});
                fields[field] = json!(payload);
                assert!(
                    mail(fields).unwrap_err().ends_with("a single line of text"),
                    "{field}: {payload:?}"
                );
            }
        }
        assert_eq!(
            mail(json!({"subject": "s", "body": "b"})).unwrap_err(),
            "Missing required field: to"
        );
    }

    #[test]
    fn a_subject_outside_ascii_is_sent_as_encoded_words() {
        let subject = "Überraschung für alle Kolleginnen und Kollegen: die nächste Feier 🎉 🎉 🎉";
        let words = encoded_words(subject);
        let decoded: String = words
            .split("\r\n ")
            .map(|word| {
                assert!(word.len() <= 75, "{word}");
                let base64 = word
                    .strip_prefix("=?UTF-8?B?")
                    .and_then(|w| w.strip_suffix("?="))
                    .unwrap();
                String::from_utf8(STANDARD.decode(base64).unwrap()).unwrap()
            })
            .collect();
        assert_eq!(decoded, subject);
        assert_eq!(encoded_words("plain"), "plain");
    }
}
