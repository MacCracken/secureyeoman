//! The instance this node belongs to: registering with it, and telling it at
//! intervals that the node is alive.

use std::net::IpAddr;
use std::time::Duration;

use reqwest::{RequestBuilder, StatusCode, Url};
use serde::Deserialize;
use tracing::{info, warn};

use crate::capabilities::EdgeCapabilities;
use crate::env_value;

/// How often the parent hears from the node, and how long the node waits
/// before it asks again after a failure.
pub const HEARTBEAT: Duration = Duration::from_secs(60);
const TIMEOUT: Duration = Duration::from_secs(10);
/// Where the parent reaches the node, when that is not where it listens.
const PUBLIC_URL_ENV: &str = "SECUREYEOMAN_EDGE_URL";

pub struct Parent {
    url: String,
    token: Option<String>,
    announcement: serde_json::Value,
    client: reqwest::Client,
}

pub struct Registered {
    pub peer: String,
    /// The node's id in the parent's fleet, for its heartbeats. A parent that
    /// does not give it takes none from a node.
    pub node: Option<String>,
}

fn is_loopback(host: &str) -> bool {
    host.eq_ignore_ascii_case("localhost")
        || host
            .trim_matches(['[', ']'])
            .parse::<IpAddr>()
            .is_ok_and(|ip| ip.is_loopback())
}

/// The address to announce. One that means every interface is replaced by the
/// parent with the address the node called from.
fn own_url(
    parent: &str,
    host: &str,
    port: u16,
    public_url: Option<String>,
) -> Result<String, String> {
    if let Some(url) = public_url {
        return match Url::parse(&url) {
            Ok(u) if matches!(u.scheme(), "http" | "https") => {
                Ok(url.trim_end_matches('/').to_string())
            }
            _ => Err(format!("{PUBLIC_URL_ENV} is not an http(s) URL: {url}")),
        };
    }
    let parent = Url::parse(parent).map_err(|e| format!("the parent's URL is not one: {e}"))?;
    if is_loopback(host) && !parent.host_str().is_some_and(is_loopback) {
        return Err(format!(
            "the parent cannot reach {host}, which is this machine. Set {PUBLIC_URL_ENV} to an \
             address of this node that it can reach"
        ));
    }
    let host = match host.parse::<IpAddr>() {
        Ok(IpAddr::V6(ip)) => format!("[{ip}]"),
        _ => host.to_string(),
    };
    Ok(format!("http://{host}:{port}"))
}

impl Parent {
    /// The parent at `url`, for a node listening on `host` and `port`.
    pub fn new(
        url: &str,
        token: Option<String>,
        host: &str,
        port: u16,
        capabilities: &EdgeCapabilities,
    ) -> Result<Self, String> {
        let own_url = own_url(url, host, port, env_value(PUBLIC_URL_ENV))?;
        Ok(Self {
            url: url.trim_end_matches('/').to_string(),
            token,
            announcement: serde_json::json!({
                "url": own_url,
                "name": capabilities.hostname,
                "capabilities": capabilities,
                "version": crate::VERSION,
                "mode": "edge",
            }),
            client: reqwest::Client::new(),
        })
    }

    fn post(&self, path: &str, body: &serde_json::Value) -> RequestBuilder {
        let request = self
            .client
            .post(format!("{}{path}", self.url))
            .json(body)
            .timeout(TIMEOUT);
        // An API key (`sck_…`) goes in a header of its own; a login token is a
        // bearer token.
        match self.token.as_deref() {
            Some(key) if key.starts_with("sck_") => request.header("x-api-key", key),
            Some(token) => request.bearer_auth(token),
            None => request,
        }
    }

    pub async fn register(&self) -> Result<Registered, String> {
        #[derive(Deserialize)]
        struct Row {
            id: String,
        }
        #[derive(Deserialize)]
        struct Answer {
            peer: Row,
            node: Option<Row>,
        }
        let response = self
            .post("/api/v1/a2a/peers/local", &self.announcement)
            .send()
            .await
            .map_err(|e| format!("Request failed: {e}"))?;
        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            return Err(format!("Registration failed ({status}): {text}"));
        }
        let answer: Answer = response
            .json()
            .await
            .map_err(|e| format!("Parse failed: {e}"))?;
        Ok(Registered {
            peer: answer.peer.id,
            node: answer.node.map(|n| n.id),
        })
    }

    /// `false` when the parent does not know the node any more.
    async fn heartbeat(&self, node: &str) -> Result<bool, String> {
        let body = serde_json::json!({ "currentVersion": crate::VERSION });
        let response = self
            .post(&format!("/api/v1/edge/nodes/{node}/heartbeat"), &body)
            .send()
            .await
            .map_err(|e| format!("Request failed: {e}"))?;
        match response.status() {
            StatusCode::NOT_FOUND => Ok(false),
            status if status.is_success() => Ok(true),
            status => Err(format!("Heartbeat refused ({status})")),
        }
    }

    /// Register, however long the parent takes to come up, and send it a
    /// heartbeat from then on.
    pub async fn keep_in_touch(self, every: Duration) {
        let mut node: Option<String> = None;
        loop {
            match &node {
                None => match self.register().await {
                    Ok(registered) => {
                        info!(parent_url = %self.url, peer_id = %registered.peer, "Registered with parent");
                        if registered.node.is_none() {
                            return;
                        }
                        node = registered.node;
                    }
                    Err(e) => {
                        warn!(parent_url = %self.url, error = %e, "Failed to register with parent; trying again");
                    }
                },
                Some(id) => match self.heartbeat(id).await {
                    Ok(true) => {}
                    Ok(false) => {
                        node = None;
                        continue;
                    }
                    Err(e) => warn!(parent_url = %self.url, error = %e, "Heartbeat failed"),
                },
            }
            tokio::time::sleep(every).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::{HeaderMap, Uri};
    use axum::response::IntoResponse;
    use tokio::sync::mpsc;

    fn node_of(url: &str, token: Option<&str>) -> Parent {
        let capabilities = crate::capabilities::detect();
        Parent::new(url, token.map(Into::into), "0.0.0.0", 18900, &capabilities).unwrap()
    }

    /// A parent that gives these answers, one per request, and reports the
    /// path, the credentials and the body of each.
    async fn parent(
        answers: Vec<(u16, serde_json::Value)>,
    ) -> (String, mpsc::UnboundedReceiver<(String, String, String)>) {
        let (report, reports) = mpsc::unbounded_channel();
        let answers = std::sync::Arc::new(std::sync::Mutex::new(answers.into_iter()));
        let app = axum::Router::new().fallback(
            move |uri: Uri, headers: HeaderMap, body: String| async move {
                let sent = ["authorization", "x-api-key"]
                    .iter()
                    .filter_map(|h| Some(format!("{h}={}", headers.get(*h)?.to_str().ok()?)))
                    .collect::<String>();
                let _ = report.send((uri.path().to_string(), sent, body));
                let answer = answers.lock().unwrap().next();
                let (status, body) = answer.unwrap_or((200, serde_json::json!({})));
                (
                    axum::http::StatusCode::from_u16(status).unwrap(),
                    axum::Json(body),
                )
                    .into_response()
            },
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (url, reports)
    }

    fn registered(node: Option<&str>) -> (u16, serde_json::Value) {
        let node = node.map(|id| serde_json::json!({ "id": id }));
        (
            201,
            serde_json::json!({ "peer": { "id": "p" }, "node": node }),
        )
    }

    #[tokio::test]
    async fn an_api_key_is_sent_as_one() {
        for (token, sent) in [
            (Some("sck_k"), "x-api-key=sck_k"),
            (Some("a.b.c"), "authorization=Bearer a.b.c"),
            (None, ""),
        ] {
            let (url, mut reports) = parent(vec![registered(None)]).await;
            node_of(&url, token).register().await.unwrap();
            assert_eq!(reports.recv().await.unwrap().1, sent);
        }
    }

    #[tokio::test]
    async fn the_parent_is_asked_until_it_answers_and_hears_from_the_node_after() {
        let (url, mut reports) = parent(vec![
            (503, serde_json::json!({ "error": "starting" })),
            registered(Some("n1")),
            (200, serde_json::json!({ "node": {} })),
            (503, serde_json::json!({ "error": "restarting" })),
            (404, serde_json::json!({ "error": "Edge node not found" })),
            registered(Some("n2")),
        ])
        .await;
        let node = node_of(&url, Some("sck_k"));
        let task = tokio::spawn(node.keep_in_touch(Duration::from_millis(1)));
        const REGISTER: &str = "/api/v1/a2a/peers/local";
        for path in [
            REGISTER,
            REGISTER,
            "/api/v1/edge/nodes/n1/heartbeat",
            "/api/v1/edge/nodes/n1/heartbeat",
            "/api/v1/edge/nodes/n1/heartbeat",
            REGISTER,
            "/api/v1/edge/nodes/n2/heartbeat",
        ] {
            let (asked, credentials, body) =
                tokio::time::timeout(Duration::from_secs(60), reports.recv())
                    .await
                    .expect("the node fell silent")
                    .unwrap();
            assert_eq!(asked, path);
            assert_eq!(credentials, "x-api-key=sck_k");
            let body: serde_json::Value = serde_json::from_str(&body).unwrap();
            if path == REGISTER {
                // Where it listens, not where the environment says.
                assert_eq!(body["url"], "http://0.0.0.0:18900");
            } else {
                assert_eq!(body["currentVersion"], crate::VERSION);
            }
        }
        task.abort();
    }

    #[tokio::test]
    async fn a_parent_that_takes_no_heartbeat_is_not_sent_any() {
        let (url, mut reports) = parent(vec![registered(None)]).await;
        node_of(&url, None)
            .keep_in_touch(Duration::from_millis(1))
            .await;
        assert!(reports.recv().await.is_some());
        assert!(reports.try_recv().is_err());
    }

    #[test]
    fn the_announced_address_is_one_the_parent_can_reach() {
        let hub = "https://hub.example.com";
        let url = |parent: &str, host: &str, public: Option<&str>| {
            own_url(parent, host, 18891, public.map(Into::into))
        };
        assert_eq!(url(hub, "0.0.0.0", None).unwrap(), "http://0.0.0.0:18891");
        assert_eq!(url(hub, "::", None).unwrap(), "http://[::]:18891");
        assert_eq!(url(hub, "10.0.0.7", None).unwrap(), "http://10.0.0.7:18891");
        // Behind NAT or a proxy only the operator knows it.
        assert_eq!(
            url(hub, "127.0.0.1", Some("https://edge.example.com/")).unwrap(),
            "https://edge.example.com"
        );
        for host in ["127.0.0.1", "::1", "localhost"] {
            let error = url(hub, host, None).unwrap_err();
            assert!(error.contains(PUBLIC_URL_ENV), "{error}");
        }
        assert_eq!(
            url("http://localhost:18789", "127.0.0.1", None).unwrap(),
            "http://127.0.0.1:18891"
        );
        assert!(url(hub, "0.0.0.0", Some("edge:1")).is_err());
        assert!(url("hub.example.com", "0.0.0.0", None).is_err());
    }
}
