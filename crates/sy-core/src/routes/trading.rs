//! Trading proxy routes — market data (Alpha Vantage or Finnhub) and BullShift.
//!
//! Env: `ALPHAVANTAGE_API_KEY` or `FINNHUB_API_KEY`, `BULLSHIFT_API_URL`.

use axum::extract::Query;
use axum::http::StatusCode;
use axum::routing::get;
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::integrations::upstream::{Refusal, Upstream, env_value, refuse};
use crate::privacy::redact::REDACTED;
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/trading/quote", get(quote))
        .route("/api/v1/trading/history", get(history))
        .route("/api/v1/trading/historical", get(history))
        .route("/api/v1/trading/search", get(search))
        .route("/api/v1/trading/bullshift/positions", get(bs_positions))
        .route("/api/v1/trading/bullshift/account", get(bs_account))
        .route("/api/v1/trading/bullshift/health", get(bs_health))
}

enum MarketProvider {
    AlphaVantage(String),
    Finnhub(String),
}

impl MarketProvider {
    fn configured() -> Result<Self, Refusal> {
        env_value("ALPHAVANTAGE_API_KEY")
            .map(Self::AlphaVantage)
            .or_else(|| env_value("FINNHUB_API_KEY").map(Self::Finnhub))
            .ok_or_else(|| {
                refuse(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "No market data API key configured",
                )
            })
    }

    fn name(&self) -> &'static str {
        match self {
            Self::AlphaVantage(_) => "alphavantage",
            Self::Finnhub(_) => "finnhub",
        }
    }
}

/// Ask Alpha Vantage, which has one path for every function.
async fn alpha_vantage(key: &str, query: &[(&str, Option<&str>)]) -> Result<Value, Refusal> {
    let mut query = query.to_vec();
    query.push(("apikey", Some(key)));
    let data = Upstream::at("SY_ALPHAVANTAGE_API_URL", "https://www.alphavantage.co")
        .get(&["query"], &query)
        .await
        .map_err(|(_, body)| market_error(&body["error"], key))?;
    // It reports errors and rate limits in a 200.
    for field in ["Error Message", "Information", "Note"] {
        if data[field].is_string() {
            return Err(market_error(&data[field], key));
        }
    }
    Ok(data)
}

async fn finnhub(
    key: &str,
    path: &[&str],
    query: &[(&str, Option<&str>)],
) -> Result<Value, Refusal> {
    Upstream::at("SY_FINNHUB_API_URL", "https://finnhub.io/api/v1")
        .header("x-finnhub-token", key)
        .get(path, query)
        .await
        .map_err(|(_, body)| market_error(&body["error"], key))
}

/// A failure at the provider is a 502 here: its 401 is about the API key, not
/// about the caller's session. Alpha Vantage quotes the key in its messages.
fn market_error(message: &Value, key: &str) -> Refusal {
    let message = message.as_str().unwrap_or_default().replace(key, REDACTED);
    refuse(
        StatusCode::BAD_GATEWAY,
        format!("Market data error: {message}"),
    )
}

/// A query parameter that must be there.
fn required(value: Option<String>, name: &str) -> Result<String, Refusal> {
    value.filter(|v| !v.is_empty()).ok_or_else(|| {
        refuse(
            StatusCode::BAD_REQUEST,
            format!("Missing required query parameter: {name}"),
        )
    })
}

#[derive(Deserialize)]
struct SymbolQuery {
    symbol: Option<String>,
}

async fn quote(Query(q): Query<SymbolQuery>) -> Result<Json<Value>, Refusal> {
    let symbol = required(q.symbol, "symbol")?;
    let provider = MarketProvider::configured()?;
    let data = match &provider {
        MarketProvider::AlphaVantage(key) => {
            let query = [
                ("function", Some("GLOBAL_QUOTE")),
                ("symbol", Some(symbol.as_str())),
            ];
            alpha_vantage(key, &query).await?
        }
        MarketProvider::Finnhub(key) => {
            let symbol = symbol.to_uppercase();
            finnhub(key, &["quote"], &[("symbol", Some(&symbol))]).await?
        }
    };
    Ok(Json(json!({
        "provider": provider.name(),
        "symbol": symbol,
        "data": data,
    })))
}

#[derive(Deserialize)]
struct HistoryQuery {
    symbol: Option<String>,
    /// How far back to go. Alpha Vantage always sends its last 100 points.
    days: Option<i64>,
    /// `daily`, `weekly` or `monthly`.
    interval: Option<String>,
}

async fn history(Query(q): Query<HistoryQuery>) -> Result<Json<Value>, Refusal> {
    let symbol = required(q.symbol, "symbol")?;
    let provider = MarketProvider::configured()?;
    let (function, resolution) = match q.interval.as_deref() {
        Some("weekly") => ("TIME_SERIES_WEEKLY", "W"),
        Some("monthly") => ("TIME_SERIES_MONTHLY", "M"),
        _ => ("TIME_SERIES_DAILY", "D"),
    };
    let data = match &provider {
        MarketProvider::AlphaVantage(key) => {
            let query = [
                ("function", Some(function)),
                ("symbol", Some(symbol.as_str())),
                ("outputsize", Some("compact")),
            ];
            alpha_vantage(key, &query).await?
        }
        MarketProvider::Finnhub(key) => {
            let days = q.days.unwrap_or(100).clamp(1, 365);
            let to = chrono::Utc::now().timestamp();
            let query = [
                ("symbol", symbol.to_uppercase()),
                ("resolution", resolution.to_string()),
                ("from", (to - days * 86_400).to_string()),
                ("to", to.to_string()),
            ];
            let query: Vec<_> = query
                .iter()
                .map(|(name, value)| (*name, Some(value.as_str())))
                .collect();
            finnhub(key, &["stock", "candle"], &query).await?
        }
    };
    Ok(Json(json!({
        "provider": provider.name(),
        "symbol": symbol,
        "data": data,
    })))
}

#[derive(Deserialize)]
struct SearchQuery {
    keywords: Option<String>,
}

async fn search(Query(q): Query<SearchQuery>) -> Result<Json<Value>, Refusal> {
    let keywords = required(q.keywords, "keywords")?;
    let provider = MarketProvider::configured()?;
    let data = match &provider {
        MarketProvider::AlphaVantage(key) => {
            let query = [
                ("function", Some("SYMBOL_SEARCH")),
                ("keywords", Some(keywords.as_str())),
            ];
            alpha_vantage(key, &query).await?
        }
        MarketProvider::Finnhub(key) => {
            finnhub(key, &["search"], &[("q", Some(keywords.as_str()))]).await?
        }
    };
    Ok(Json(json!({ "provider": provider.name(), "data": data })))
}

/// Ask BullShift. As with market data, a failure there is a 502 here: the
/// dashboard ends the session on a 401.
async fn bullshift(path: &[&str]) -> Result<Json<Value>, Refusal> {
    Upstream::at("BULLSHIFT_API_URL", "http://localhost:8787")
        .get(path, &[])
        .await
        .map(Json)
        .map_err(|(_, body)| (StatusCode::BAD_GATEWAY, body))
}

async fn bs_positions() -> Result<Json<Value>, Refusal> {
    bullshift(&["v1", "positions"]).await
}

async fn bs_account() -> Result<Json<Value>, Refusal> {
    bullshift(&["v1", "account"]).await
}

async fn bs_health() -> Result<Json<Value>, Refusal> {
    bullshift(&["health"]).await
}
