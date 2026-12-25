//! One request to a provider's API: the URL is assembled from encoded parts,
//! the credentials go into headers, and the answer or the reason there is
//! none comes back as JSON.

use std::time::Duration;

use axum::Json;
use axum::http::StatusCode;
use reqwest::{Method, Url};
use serde_json::Value;

pub use crate::types::config::env_value;

/// A hard limit per request, as the TS gateway had: the shared client only
/// bounds the silence between two reads.
const TIMEOUT: Duration = Duration::from_secs(30);
/// The longest answer read. A mail of 25 MB, Gmail's limit, is 34 MB of base64.
const MAX_ANSWER: usize = 50 * 1024 * 1024;
/// How much of an error answer is passed on: a message, but not the whole web
/// page that a wrong address answers with.
const MAX_ERROR_CHARS: usize = 2000;

/// What a handler answers when it cannot do what was asked.
pub type Refusal = (StatusCode, Json<Value>);

pub fn refuse(status: StatusCode, message: impl Into<String>) -> Refusal {
    (status, Json(serde_json::json!({ "error": message.into() })))
}

/// A 400 for a request that leaves out what the provider needs.
pub fn missing(what: &str) -> Refusal {
    refuse(
        StatusCode::BAD_REQUEST,
        format!("Missing required field: {what}"),
    )
}

/// Add an optional field to a request body, leaving it out when not given.
pub fn set<T: Into<Value>>(body: &mut Value, field: &str, value: Option<T>) {
    if let Some(value) = value {
        body[field] = value.into();
    }
}

/// A provider's API together with the headers every request to it carries.
pub struct Upstream {
    base: String,
    headers: Vec<(&'static str, String)>,
}

impl Upstream {
    pub fn new(base: impl Into<String>) -> Self {
        Self {
            base: base.into(),
            headers: Vec::new(),
        }
    }

    /// The API at `default`, or where the variable `override_var` says it is.
    /// Where credentials go along, the variable's name starts with `SY_`: the
    /// secrets API cannot set those, so it cannot have the credentials sent to
    /// another server.
    pub fn at(override_var: &str, default: &str) -> Self {
        Self::new(env_value(override_var).unwrap_or_else(|| default.to_string()))
    }

    pub fn header(mut self, name: &'static str, value: impl Into<String>) -> Self {
        self.headers.push((name, value.into()));
        self
    }

    pub fn bearer(self, token: &str) -> Self {
        self.header("authorization", format!("Bearer {token}"))
    }

    pub async fn get(
        &self,
        path: &[&str],
        query: &[(&str, Option<&str>)],
    ) -> Result<Value, Refusal> {
        self.send(Method::GET, path, query, None).await
    }

    pub async fn post(&self, path: &[&str], body: &Value) -> Result<Value, Refusal> {
        self.send(Method::POST, path, &[], Some(body)).await
    }

    /// Send a request and return the JSON it was answered with (`null` for an
    /// empty answer). Each entry of `path` becomes one encoded path segment;
    /// query parameters without a value are left out.
    pub async fn send(
        &self,
        method: Method,
        path: &[&str],
        query: &[(&str, Option<&str>)],
        body: Option<&Value>,
    ) -> Result<Value, Refusal> {
        let empty_post = method == Method::POST && body.is_none();
        let mut request = crate::net::client()
            .request(method, self.url(path, query)?)
            .timeout(TIMEOUT);
        for (name, value) in &self.headers {
            request = request.header(*name, value);
        }
        if let Some(body) = body {
            request = request.json(body);
        } else if empty_post {
            // Left out otherwise, and Google answers 411 without it.
            request = request.header("content-length", "0");
        }
        // The URL stays out of the message: Alpha Vantage's holds the API key.
        let failed = |e: reqwest::Error| {
            refuse(
                StatusCode::BAD_GATEWAY,
                format!("Upstream request failed: {}", e.without_url()),
            )
        };
        let mut response = request.send().await.map_err(failed)?;
        let status = response.status();
        let mut answer = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(failed)? {
            if answer.len() + chunk.len() > MAX_ANSWER {
                return Err(refuse(
                    StatusCode::BAD_GATEWAY,
                    "The upstream API sent too long an answer",
                ));
            }
            answer.extend_from_slice(&chunk);
        }
        if !status.is_success() {
            // PostgreSQL, which keeps the reason a connection failed, stores
            // no NUL.
            let message: String = String::from_utf8_lossy(&answer)
                .chars()
                .filter(|c| *c != '\0')
                .take(MAX_ERROR_CHARS)
                .collect();
            return Err(refuse(status, message));
        }
        if answer.is_empty() {
            return Ok(Value::Null);
        }
        serde_json::from_slice(&answer).map_err(|_| {
            refuse(
                StatusCode::BAD_GATEWAY,
                "The upstream API sent an answer that is not JSON",
            )
        })
    }

    fn url(&self, path: &[&str], query: &[(&str, Option<&str>)]) -> Result<Url, Refusal> {
        let invalid_base = || {
            refuse(
                StatusCode::BAD_REQUEST,
                "The API address is not a valid URL",
            )
        };
        let mut url = Url::parse(&self.base).map_err(|_| invalid_base())?;
        {
            let mut segments = url.path_segments_mut().map_err(|()| invalid_base())?;
            segments.pop_if_empty();
            for segment in path {
                // `push` drops the dot segments instead of encoding them, which
                // would address another resource.
                if matches!(*segment, "" | "." | "..") {
                    return Err(refuse(StatusCode::BAD_REQUEST, "Invalid path parameter"));
                }
                segments.push(segment);
            }
        }
        let mut given = query
            .iter()
            .filter_map(|(name, value)| Some((*name, value.filter(|v| !v.is_empty())?)))
            .peekable();
        if given.peek().is_some() {
            url.query_pairs_mut().extend_pairs(given);
        }
        Ok(url)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(base: &str, path: &[&str], query: &[(&str, Option<&str>)]) -> Result<String, String> {
        Upstream::new(base)
            .url(path, query)
            .map(String::from)
            .map_err(|(_, Json(body))| body["error"].as_str().unwrap().to_string())
    }

    #[test]
    fn a_path_parameter_stays_one_segment_and_a_query_value_stays_one_value() {
        // A holiday calendar's id holds a `#`, which would cut the path short.
        assert_eq!(
            url(
                "https://api.example/v3/",
                &[
                    "calendars",
                    "en.usa#holiday@group.v.calendar.google.com",
                    "events"
                ],
                &[]
            )
            .unwrap(),
            "https://api.example/v3/calendars/en.usa%23holiday@group.v.calendar.google.com/events"
        );
        assert_eq!(
            url("https://api.example", &["a/../b?x=1", "%2e%2e"], &[]).unwrap(),
            "https://api.example/a%2F..%2Fb%3Fx=1/%252e%252e"
        );
        assert_eq!(
            url(
                "https://api.example",
                &["search"],
                &[
                    ("q", Some("from:a&b #x+y é")),
                    ("page", None),
                    ("cursor", Some(""))
                ]
            )
            .unwrap(),
            "https://api.example/search?q=from%3Aa%26b+%23x%2By+%C3%A9"
        );
        // No parameter given: no trailing `?`.
        assert_eq!(
            url("https://api.example", &["me"], &[("page", None)]).unwrap(),
            "https://api.example/me"
        );
    }

    #[test]
    fn segments_that_would_be_dropped_are_refused() {
        for bad in ["", ".", ".."] {
            assert_eq!(
                url("https://api.example/v3", &["calendars", bad, "events"], &[]).unwrap_err(),
                "Invalid path parameter",
                "{bad:?}"
            );
        }
        assert!(url("not a url", &["x"], &[]).is_err());
    }

    #[tokio::test]
    async fn no_more_of_an_answer_is_kept_than_is_of_use() {
        let app = axum::Router::new()
            .route(
                "/long",
                axum::routing::get(|| async { vec![b' '; MAX_ANSWER + 1] }),
            )
            .route(
                "/page",
                axum::routing::get(|| async {
                    let page = format!("a\0b{}", "ü".repeat(MAX_ERROR_CHARS));
                    (StatusCode::NOT_FOUND, page)
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let api = Upstream::new(format!("http://{}", listener.local_addr().unwrap()));
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let (status, Json(body)) = api.get(&["long"], &[]).await.unwrap_err();
        assert_eq!(status, StatusCode::BAD_GATEWAY);
        assert_eq!(body["error"], "The upstream API sent too long an answer");
        let (status, Json(body)) = api.get(&["page"], &[]).await.unwrap_err();
        assert_eq!(status, StatusCode::NOT_FOUND);
        let expected = format!("ab{}", "ü".repeat(MAX_ERROR_CHARS - 2));
        assert_eq!(body["error"], expected.as_str());
    }
}
