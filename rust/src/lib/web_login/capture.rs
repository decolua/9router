// Token harvesting from a live browser context (port of webLogin.js harvest()).

use super::config::{CredentialFrom, TokenKind, WebLoginConfig};
use super::js;
use serde_json::Value;
use std::collections::HashMap;

#[derive(Clone, Debug)]
pub struct Cookie {
    pub name: String,
    pub value: String,
    pub domain: String,
}

#[derive(Clone, Debug)]
pub struct PageStorage {
    pub url: String,
    pub values: HashMap<String, String>,
}

#[derive(Clone, Debug)]
pub struct Harvest {
    pub ready: bool,
    pub cookie_header: String,
    pub local_storage_values: HashMap<String, String>,
}

fn matches_domain(cookie_domain: &str, host: &str) -> bool {
    let want = cookie_domain
        .strip_prefix('.')
        .unwrap_or(cookie_domain)
        .to_lowercase();
    let host = host.strip_prefix('.').unwrap_or(host).to_lowercase();
    want.is_empty() || host == want || host.ends_with(&format!(".{want}"))
}

fn find_cookie_value(jar: &HashMap<String, String>, name: &str) -> Option<String> {
    if let Some(direct) = jar.get(name) {
        if !direct.is_empty() {
            return Some(direct.clone());
        }
    }
    let prefix = format!("{name}.");
    let mut chunks: HashMap<i64, String> = HashMap::new();
    for (cookie_name, value) in jar {
        if !cookie_name.starts_with(&prefix) {
            continue;
        }
        let Some(last) = cookie_name.rsplit('.').next() else {
            continue;
        };
        let index = js::number_from_str(last);
        if index.is_finite() && index.fract() == 0.0 {
            chunks.insert(index as i64, value.clone());
        }
    }
    let mut joined = String::new();
    let mut index = 0i64;
    let mut found = false;
    while let Some(part) = chunks.get(&index) {
        found = true;
        joined.push_str(part);
        index += 1;
    }
    found.then_some(joined)
}

pub fn harvest(cookies: &[Cookie], pages: &[PageStorage], config: &WebLoginConfig) -> Harvest {
    let filtered: Vec<&Cookie> = cookies
        .iter()
        .filter(|cookie| matches_domain(config.cookie_domain, &cookie.domain))
        .collect();
    let mut jar: HashMap<String, String> = HashMap::new();
    for cookie in &filtered {
        jar.insert(cookie.name.clone(), cookie.value.clone());
    }

    let mut local_storage_values: HashMap<String, String> = HashMap::new();
    let first_name = config.token_sources.first().map(|source| source.name);
    for page in pages {
        if first_name
            .and_then(|name| local_storage_values.get(name))
            .is_some_and(|value| !value.is_empty())
        {
            break;
        }
        if !(page.url.starts_with("http:") || page.url.starts_with("https:")) {
            continue;
        }
        for source in config
            .token_sources
            .iter()
            .filter(|source| source.kind == TokenKind::LocalStorage)
        {
            if let Some(value) = page.values.get(source.name) {
                if !value.is_empty() {
                    local_storage_values.insert(source.name.to_owned(), value.clone());
                }
            }
        }
    }

    let ready = config.token_sources.iter().all(|source| {
        if source.optional {
            return true;
        }
        let value = match source.kind {
            TokenKind::Cookie => find_cookie_value(&jar, source.name),
            TokenKind::LocalStorage => local_storage_values
                .get(source.name)
                .filter(|value| !value.is_empty())
                .cloned(),
        };
        let Some(value) = value else {
            return false;
        };
        if value.is_empty() {
            return false;
        }
        if let Some(validate) = source.validate {
            validate(&value)
        } else if let Some(validate) = config.validate_token {
            validate(&value)
        } else {
            true
        }
    });

    let mut header_cookies: Vec<&Cookie> = filtered
        .iter()
        .copied()
        .filter(|cookie| !cookie.value.is_empty())
        .collect();
    header_cookies.sort_by(|left, right| js::locale_compare(&left.name, &right.name));
    let cookie_header = header_cookies
        .iter()
        .map(|cookie| format!("{}={}", cookie.name, cookie.value))
        .collect::<Vec<_>>()
        .join("; ");

    Harvest {
        ready,
        cookie_header,
        local_storage_values,
    }
}

pub fn extract_credential(config: &WebLoginConfig, found: &Harvest) -> String {
    if config.credential_from == CredentialFrom::LocalStorageValue {
        let Some(source) = config.token_sources.first() else {
            return String::new();
        };
        let Some(raw) = found.local_storage_values.get(source.name) else {
            return String::new();
        };
        if let Ok(parsed) = serde_json::from_str::<Value>(raw) {
            if let Some(value) = parsed.get("value").and_then(Value::as_str) {
                return value.to_owned();
            }
        }
        return raw.clone();
    }
    found.cookie_header.clone()
}
