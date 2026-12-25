//! Shared outbound HTTP client.
//!
//! `reqwest::Client::new()` has no timeouts at all: an upstream that accepts a
//! connection and then goes silent pins the calling request task forever, and
//! enough of those exhaust the server's backpressure budget. Every client here
//! also carries its own connection pool, so sharing one reuses connections.

use std::net::SocketAddr;
use std::sync::LazyLock;
use std::time::Duration;

use reqwest::dns::{Addrs, Name, Resolve, Resolving};

/// Bound on establishing a connection (TCP + TLS) to any upstream.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Bound on silence between reads. Deliberately no *total* timeout: SSE relays
/// and slow model calls legitimately run long while still making progress.
/// Calls that want a hard deadline set `.timeout(..)` per request.
const READ_TIMEOUT: Duration = Duration::from_secs(300);

static CLIENT: LazyLock<reqwest::Client> = LazyLock::new(|| {
    reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .read_timeout(READ_TIMEOUT)
        // reqwest sends none by default, and GitHub refuses requests without one.
        .user_agent(concat!("SecureYeoman/", env!("CARGO_PKG_VERSION")))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
});

/// The shared outbound client (cheap to clone; clones share the pool).
pub fn client() -> reqwest::Client {
    CLIENT.clone()
}

fn no_redirects() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .read_timeout(READ_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
}

static NO_REDIRECT_CLIENT: LazyLock<Option<reqwest::Client>> =
    LazyLock::new(|| no_redirects().build().ok());

/// A client that follows no redirects. `None` when it cannot be built;
/// following redirects is no substitute.
pub fn no_redirect_client() -> Option<reqwest::Client> {
    NO_REDIRECT_CLIENT.clone()
}

static PUBLIC_CLIENT: LazyLock<Option<reqwest::Client>> =
    LazyLock::new(|| no_redirects().dns_resolver(PublicAddresses).build().ok());

/// A client for URLs that users supply, to be checked with
/// [`is_public_http_url`] first. Neither a redirect nor a public name with a
/// private address leads it to an internal service.
pub fn public_client() -> Option<reqwest::Client> {
    PUBLIC_CLIENT.clone()
}

/// Finds only the public addresses of a name.
struct PublicAddresses;

impl Resolve for PublicAddresses {
    fn resolve(&self, name: Name) -> Resolving {
        Box::pin(async move {
            let trusted = is_proxy(name.as_str());
            let addresses: Vec<SocketAddr> = tokio::net::lookup_host((name.as_str(), 0))
                .await?
                .filter(|address| trusted || is_public_ip(address.ip()))
                .collect();
            if addresses.is_empty() {
                return Err("the name has no public address".into());
            }
            Ok(Box::new(addresses.into_iter()) as Addrs)
        })
    }
}

/// Whether `name` is the proxy that the operator set, which is asked for here
/// too and is usually on a private address.
fn is_proxy(name: &str) -> bool {
    ["http_proxy", "https_proxy", "all_proxy"]
        .iter()
        .flat_map(|key| [key.to_string(), key.to_uppercase()])
        .filter_map(|key| crate::types::config::env_value(&key))
        .filter_map(|value| {
            // `proxy:3128` is allowed, and to the parser a scheme
            let value = if value.contains("://") {
                value
            } else {
                format!("http://{value}")
            };
            reqwest::Url::parse(&value).ok()
        })
        .any(|url| url.host_str() == Some(name))
}

/// Whether `url` may be called on a user's behalf: http(s), and not naming a
/// loopback, private, link-local or cloud metadata address (the TS
/// `isPrivateUrl` guard). It does not resolve host names: [`public_client`]
/// does when it calls the URL.
pub fn is_public_http_url(url: &str) -> bool {
    const INTERNAL_HOSTS: &[&str] = &[
        "localhost",
        "ip6-localhost",
        "ip6-loopback",
        "metadata.google.internal",
        "metadata.internal",
        "instance-data",
        "host.docker.internal",
    ];
    let Ok(url) = reqwest::Url::parse(url) else {
        return false;
    };
    if !matches!(url.scheme(), "http" | "https") {
        return false;
    }
    // The parser has normalised the host: lower case, and IPv4 in any
    // notation (`2130706433`, `0x7f.1`) as four decimal numbers.
    let host = url.host_str().unwrap_or_default().trim_end_matches('.');
    let address = host.trim_start_matches('[').trim_end_matches(']');
    match address.parse::<std::net::IpAddr>() {
        Ok(ip) => is_public_ip(ip),
        Err(_) => {
            !host.is_empty() && !host.ends_with(".localhost") && !INTERNAL_HOSTS.contains(&host)
        }
    }
}

fn is_public_ip(ip: std::net::IpAddr) -> bool {
    match ip.to_canonical() {
        std::net::IpAddr::V4(v4) => {
            let [a, b, ..] = v4.octets();
            !(v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_broadcast()
                || v4.is_multicast()
                || a == 0
                // 100.64.0.0/10, carrier-grade NAT.
                || (a == 100 && (64..128).contains(&b)))
        }
        std::net::IpAddr::V6(v6) => {
            !(v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || v6.is_unique_local()
                || v6.is_unicast_link_local())
        }
    }
}

/// Whether a caller-supplied path parameter can go, as it is, into the path
/// of an upstream API request: an identifier of ASCII letters, digits and
/// `-_.~@:+=,`, and not the dot segment `.` or `..`.
pub fn is_safe_path_segment(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 1024
        && s != "."
        && s != ".."
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.~@:+=,".contains(&b))
}

/// Route layer for routers that call upstream APIs with stored credentials:
/// refuses a request whose path parameters could change the upstream path.
/// axum decodes `%2F` and `%3F` in parameters, so an event id of
/// `..%2F..%2Fusers%2Fme` or `x%3Fdelete%3Dtrue` would otherwise send the
/// integration's credentials to another endpoint of the upstream API.
pub async fn reject_unsafe_path_params(
    params: axum::extract::RawPathParams,
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    use axum::response::IntoResponse;
    if let Some((name, _)) = params.iter().find(|(_, v)| !is_safe_path_segment(v)) {
        return (
            axum::http::StatusCode::BAD_REQUEST,
            axum::Json(serde_json::json!({ "error": format!("Invalid {name}") })),
        )
            .into_response();
    }
    next.run(req).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_name_with_a_private_address_is_not_called() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!(
            "http://localhost:{}/",
            listener.local_addr().unwrap().port()
        );
        let app = axum::Router::new().route("/", axum::routing::get(async || "internal"));
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let error = public_client().unwrap().get(&url).send().await.unwrap_err();
        assert!(error.is_connect(), "{error:?}");
        assert!(
            format!("{error:?}").contains("no public address"),
            "{error:?}"
        );
        let answer = no_redirect_client().unwrap().get(&url).send().await;
        assert_eq!(answer.unwrap().text().await.unwrap(), "internal");
    }

    #[test]
    fn only_public_http_urls_are_called_for_users() {
        for ok in [
            "https://peer.example.com",
            "http://peer.example.com:8080/base",
            "https://8.8.8.8",
            "https://172.32.0.1",
            "https://[2606:4700::1111]/",
        ] {
            assert!(is_public_http_url(ok), "{ok}");
        }
        for bad in [
            "",
            "peer.example.com",
            "ftp://peer.example.com",
            "file:///etc/passwd",
            "http://localhost:3000",
            "http://LOCALHOST.",
            "http://api.localhost",
            "http://127.0.0.1",
            "http://2130706433",
            "http://0x7f.1",
            "http://0.0.0.0",
            "http://10.1.2.3",
            "http://172.16.0.1",
            "http://192.168.1.1",
            "http://100.64.0.1",
            "http://169.254.169.254/latest/meta-data",
            "http://metadata.google.internal",
            "http://[::1]",
            "http://[::ffff:127.0.0.1]",
            "http://[fd00::1]",
            "http://[fe80::1]",
        ] {
            assert!(!is_public_http_url(bad), "{bad}");
        }
    }

    #[test]
    fn upstream_path_segments_are_plain_identifiers() {
        for ok in [
            "PROJ-123",
            "abc123_20250101T000000Z",
            "octo-org",
            "repo.js",
            "4f7e5d0c-1a2b-4c3d-9e8f-0a1b2c3d4e5f",
            "user@example.com",
            "17",
        ] {
            assert!(is_safe_path_segment(ok), "{ok}");
        }
        for bad in [
            "", ".", "..", "../users", "a/b", "a?b=1", "a#b", "a%2Fb", "a b", "a\\b", "é",
        ] {
            assert!(!is_safe_path_segment(bad), "{bad}");
        }
        assert!(!is_safe_path_segment(&"a".repeat(1025)));
    }
}
