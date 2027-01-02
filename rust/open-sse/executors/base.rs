use crate::open_sse::lib::{NetworkPolicy, TransportError, provider_request};
use reqwest::{Response, Url, header::HeaderMap};
use serde_json::Value;
use std::time::Duration;
use tokio::time::{sleep,timeout};

pub(super) fn retry(status: u16, config: &Value) -> (u64, Duration) {
    let (count, ms) = match config.get(status.to_string()) {
        Some(rule) => (rule.as_u64().or_else(|| rule["attempts"].as_u64()).unwrap_or(0),
            rule["delayMs"].as_u64().unwrap_or(2000)),
        None => match status {
            502 => (3,3000), 503 => (3,2000), 504 => (2,3000), _ => (0,0),
        },
    };
    (count, Duration::from_millis(ms))
}

pub(super) struct Request<'a> {
    pub urls: Vec<Url>,
    pub headers: HeaderMap,
    pub body: Value,
    pub config: Value,
    pub policy: &'a NetworkPolicy<'a>,
    pub fixed: bool,
    pub claude_tools: Option<crate::open_sse::utils::claude_cloaking::ToolMap>,
}

impl Request<'_> {
    // No detached sender: dropping the future or the returned body cancels upstream.
    async fn post_once(&self, url: &Url, body: bytes::Bytes, dispatched: &mut bool) -> Result<Response, TransportError> {
        use TransportError::*;
        #[cfg(test)]
        crate::sse::replay::check_target(url, self.policy);
        let mut headers = self.headers.clone();
        for name in ["x-relay-path", "x-relay-target", "x-9r-relay-key"] { headers.remove(name); }
        let request = provider_request(reqwest::Method::POST, url, self.policy, self.fixed).await?
            .headers(headers).body(body);
        let send = async move {
            #[cfg(test)]
            if crate::sse::replay::active() {
                return Ok(crate::sse::replay::respond(request.build().map_err(|_| InvalidRequest)?));
            }
            *dispatched = true;
            request.send().await.map_err(|e| if e.is_connect() { Connection }
                else if e.is_builder() { InvalidRequest } else { DeliveryUnknown })
        };
        let response = send.await?;
        if response.status().is_redirection() { return Err(Redirect); }
        Ok(response)
    }

    pub(super) async fn send_once(&self, url: &Url, body: &Value, deadline: tokio::time::Instant)
        -> Result<Response, TransportError> {
        use TransportError::*;
        if !self.urls.contains(url) { return Err(InvalidDestination); }
        if tokio::time::Instant::now() >= deadline { return Err(Timeout); }
        let body = bytes::Bytes::from(serde_json::to_vec(body).map_err(|_| InvalidRequest)?);
        if tokio::time::Instant::now() >= deadline { return Err(Timeout); }
        let mut dispatched = false;
        tokio::time::timeout_at(deadline, self.post_once(url, body, &mut dispatched)).await.map_err(|_| Timeout)?
    }

    pub(super) fn timeout_limit(&self) -> Duration {
        Duration::from_millis(self.config["timeoutMs"].as_u64()
            .filter(|n| *n > 0).unwrap_or(60_000))
    }

    pub async fn send(&self) -> Result<Response, TransportError> {
        self.send_with_url().await.map(|(response, _)| response)
    }

    pub(super) async fn send_with_url(&self) -> Result<(Response, Url), TransportError> {
        use TransportError::*;
        let limit = self.timeout_limit();
        let body = bytes::Bytes::from(serde_json::to_vec(&self.body).map_err(|_| InvalidRequest)?);
        for (index,url) in self.urls.iter().enumerate() {
            let mut attempts = 0;
            loop {
                // A deadline during destination resolution cannot have reached the provider.
                let mut dispatched = false;
                let result = match timeout(limit, self.post_once(url, body.clone(), &mut dispatched)).await {
                    Ok(result) => result,
                    Err(_) if !dispatched => Err(Connection),
                    Err(_) => return Err(Timeout),
                };
                let status = match &result {
                    // Only the fixed Claude route uses beta=true on the shared Anthropic endpoint.
                    Ok(r) if matches!(r.status().as_u16(), 502..=504)
                        && self.fixed
                        && url.host_str() == Some("api.anthropic.com")
                        && url.query_pairs().any(|(key, value)| key == "beta" && value == "true") =>
                    {
                        return Err(DeliveryUnknown);
                    }
                    Ok(r) => r.status().as_u16(),
                    Err(Connection) => 502,
                    Err(e) => return Err(*e),
                };
                let (max, delay) = retry(status, &self.config["retry"]);
                if attempts >= max {
                    if index + 1 < self.urls.len() && (status == 429 || result.is_err()) { break; }
                    return result.map(|response| (response, url.clone()));
                }
                drop(result);
                attempts += 1;
                sleep(delay).await;
            }
        }
        Err(InvalidDestination)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn denied_local_target_stops_before_retry_or_fallback() {
        let policy = NetworkPolicy {
            local_origin: Some("http://127.0.0.1:8080"),
            proxy: Some("https://proxy.invalid"),
            ..Default::default()
        };
        let request = Request {
            urls: vec![
                Url::parse("http://127.0.0.1:8081/v1").unwrap(),
                Url::parse("http://127.0.0.1:8080/v1").unwrap(),
            ],
            headers: HeaderMap::new(),
            body: Value::Null,
            config: Value::Null,
            policy: &policy,
            fixed: false,
            claude_tools: None,
        };
        // The fallback would return ProxyUnavailable; a delayed retry would be pending.
        assert!(matches!(
            futures_util::FutureExt::now_or_never(request.send()),
            Some(Err(TransportError::InvalidDestination))
        ));
    }

    #[test]
    fn retry_budget() {
        use super::super::config;
        assert_eq!(retry(429,&Value::Null).0,0);
        assert_eq!(retry(429,&config("tokenharbor")["retry"]),(2,Duration::from_secs(2)));
        assert_eq!(retry(502,&config("claude")["retry"]),(1,Duration::ZERO));
        assert_eq!(retry(503,&config("claude")["retry"]),(3,Duration::from_secs(2)));
        assert_eq!(retry(502,&Value::Null),(3,Duration::from_secs(3)));
        assert_eq!(retry(503,&Value::Null),(3,Duration::from_secs(2)));
        assert_eq!(retry(504,&Value::Null),(2,Duration::from_secs(3)));
        assert_eq!(retry(502,&serde_json::json!({"502": 0})).0,0);
    }
}
