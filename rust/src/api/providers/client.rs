use super::{
    RawQuery, Response, SqlitePool, State, StatusCode, Value, db, failure, json, response,
};
use std::collections::BTreeSet;

// Registry order; the flag allows usage without OAuth or a lease.
const USAGE: &[(&str, bool)] = &[
    ("antigravity", false),
    ("claude", false),
    ("clinepass", true),
    ("codebuddy-cn", true),
    ("codex", false),
    ("commandcode", true),
    ("cursor", false),
    ("deepseek", true),
    ("gemini-cli", false),
    ("github", false),
    ("glm-cn", true),
    ("glm", true),
    ("grok-cli", false),
    ("groq", true),
    ("kimi", true),
    ("kiro", true),
    ("minimax-cn", true),
    ("minimax", true),
    ("ollama", true),
    ("qoder-cn", true),
    ("opencode-go", true),
    ("opencode-zen", true),
    ("openrouter", true),
    ("qoder", true),
    ("vercel-ai-gateway", true),
    ("xiaomi-mimo", true),
    ("codebuddy-intl", true),
    ("zed", false),
    ("minimax-code", false),
    ("minimax-code-global", false),
    ("synthetic", true),
    ("opendesign-go", true),
    ("deeprelay", true),
    ("google-ai-plan", false),
];
const SAFE_FIELDS: &[&str] = &[
    "id",
    "provider",
    "authType",
    "name",
    "email",
    "displayName",
    "priority",
    "globalPriority",
    "isActive",
    "defaultModel",
    "testStatus",
    "lastError",
    "lastErrorAt",
    "errorCode",
    "expiresAt",
    "lastUsedAt",
    "consecutiveUseCount",
    "createdAt",
    "updatedAt",
];
const SAFE_PSD_FIELDS: &[&str] = &[
    "baseUrl",
    "azureEndpoint",
    "deployment",
    "apiVersion",
    "accountId",
    "region",
    "projectId",
    "resourceUrl",
    "proxyPoolId",
    "connectionProxyEnabled",
    "connectionProxyUrl",
    "connectionNoProxy",
    "githubLogin",
    "githubName",
    "githubEmail",
    "githubUserId",
    "username",
    "firstName",
    "lastName",
    "authMethod",
    "authKind",
    "profileArn",
];
const DEFAULT_PAGE_SIZE: usize = 20;
const MAX_PAGE_SIZE: usize = 500;
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

fn positive(value: &str, fallback: usize) -> usize {
    let value = value.trim_start_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
    let value = value.strip_prefix('+').unwrap_or(value);
    let digits = value
        .split(|c: char| !c.is_ascii_digit())
        .next()
        .unwrap_or("");
    match digits.parse::<f64>() {
        Ok(n) if n.is_finite() && n > 0.0 => n as usize,
        _ => fallback,
    }
}

fn sanitize(mut row: Value) -> Value {
    let azure = row["provider"] == "azure";
    let Some(fields) = row.as_object_mut() else {
        return Value::Null;
    };
    fields.retain(|key, value| {
        if key == "providerSpecificData" {
            let Some(data) = value.as_object_mut() else {
                return false;
            };
            data.retain(|field, v| {
                if !SAFE_PSD_FIELDS.contains(&field.as_str()) || !super::scalar(v) {
                    return false;
                }
                match field.as_str() {
                    "azureEndpoint" => azure && super::public_azure_endpoint(v),
                    "baseUrl" | "resourceUrl" | "connectionProxyUrl" => {
                        v.is_null() || v.as_str() == Some("") || v.as_str().is_some_and(safe_url)
                    }
                    _ => true,
                }
            });
            return true;
        }
        SAFE_FIELDS.contains(&key.as_str()) && super::scalar(value)
    });
    if let Some(name) = fields.get("name").and_then(Value::as_str).filter(|s| contains_token(s)) {
        let prefix = String::from_utf16_lossy(&name.encode_utf16().take(8).collect::<Vec<_>>());
        fields.insert("name".into(), json!(format!("{prefix}***")));
    }
    if let Some(error) = fields.get_mut("lastError") {
        if !error.is_null() && error.as_str() != Some("") {
            *error = json!("Provider request failed");
        }
    }
    row
}

fn contains_token(text: &str) -> bool {
    text.split(|c: char| !c.is_ascii_alphanumeric() && !matches!(c, '_' | '-'))
        .any(|part| part.len() >= 32)
}

fn safe_url(raw: &str) -> bool {
    if raw.contains(['@', '?', '#', '\\']) || raw.chars().any(char::is_control) {
        return false;
    }
    let Ok(url) = url::Url::parse(raw) else {
        return false;
    };
    if !url.has_host() || !matches!(url.scheme(), "http" | "https" | "socks5" | "socks5h") {
        return false;
    }
    // Inspect the original path because URL parsing removes dot segments.
    let Some((_, authority)) = raw.split_once("://") else {
        return false;
    };
    let Some((_, path)) = authority.split_once('/') else {
        return true;
    };
    let encoded = format!("path={}", path.replace('&', "%26").replace('+', "%2B"));
    let Some((_, decoded)) = url::form_urlencoded::parse(encoded.as_bytes()).next() else {
        return false;
    };
    if decoded.contains(['%', '@', '?', '#', '\\', '\u{fffd}'])
        || decoded.chars().any(char::is_control)
        || contains_token(&decoded)
    {
        return false;
    }
    let lower = decoded.to_ascii_lowercase();
    let mut segments = lower.split(['/', ';', '&']).filter(|s| !s.is_empty()).peekable();
    while let Some(segment) = segments.next() {
        if segment.starts_with("sk-") || segment.starts_with("sk_") {
            return false;
        }
        let (key, inline) = segment.split_once(['=', ':']).unwrap_or((segment, ""));
        if inline.is_empty() && segments.peek().is_none() {
            continue;
        }
        if matches!(
            key.trim().replace(['-', '_'], "").as_str(),
            "key" | "apikey" | "token" | "accesstoken" | "refreshtoken" | "idtoken"
                | "secret" | "clientsecret" | "password" | "auth" | "authorization"
                | "bearer" | "signature" | "sig" | "session" | "sessiontoken"
        ) {
            return false;
        }
    }
    true
}

pub(super) async fn list(State(pool): State<SqlitePool>, RawQuery(query): RawQuery) -> Response {
    let Ok(rows) = db::get_provider_connections(&pool, None, None).await else {
        return failure(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to fetch providers",
        );
    };
    let query = url::form_urlencoded::parse(query.as_deref().unwrap_or_default().as_bytes());
    let param = |key: &str| {
        query
            .clone()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v)
            .unwrap_or_default()
    };
    let provider = param("provider");
    let status = param("accountStatus");
    let page_size = positive(&param("pageSize"), DEFAULT_PAGE_SIZE).min(MAX_PAGE_SIZE);
    let mut options = BTreeSet::new();
    let mut eligible = 0;
    let mut filtered = 0;
    let mut selected = Vec::new();
    for row in rows {
        let id = row["provider"].as_str().unwrap_or_default();
        let Some(order) = USAGE.iter().position(|&(name, _)| name == id) else {
            continue;
        };
        if !USAGE[order].1 && !matches!(row["authType"].as_str(), Some("oauth" | "mcode-lease")) {
            continue;
        }
        eligible += 1;
        options.insert(USAGE[order].0);
        if !provider.is_empty() && provider != "all" && provider != id {
            continue;
        }
        filtered += 1;
        let active = row["isActive"].as_bool().unwrap_or(true);
        if (status == "active" && !active) || (status == "inactive" && active) {
            continue;
        }
        selected.push((order, row));
    }
    if param("sort") == "provider" {
        selected.sort_by_key(|(order, _)| *order);
    } else {
        selected.sort_by(|(order_a, a), (order_b, b)| {
            let priority_a = a["priority"].as_f64().unwrap_or(MAX_SAFE_INTEGER);
            let priority_b = b["priority"].as_f64().unwrap_or(MAX_SAFE_INTEGER);
            priority_a
                .partial_cmp(&priority_b)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| USAGE[*order_a].0.cmp(USAGE[*order_b].0))
        });
    }
    let total = selected.len();
    let pages = total.div_ceil(page_size).max(1);
    let page = positive(&param("page"), 1).min(pages);
    let connections: Vec<_> = selected
        .into_iter()
        .skip((page - 1) * page_size)
        .take(page_size)
        .map(|(_, row)| sanitize(row))
        .collect();
    response(
        StatusCode::OK,
        json!({
            "connections": connections,
            "providerOptions": options,
            "pagination": {"page": page, "pageSize": page_size, "total": total, "totalPages": pages},
            "totals": {"eligibleConnections": eligible, "providerFilteredConnections": filtered}
        }),
    )
}
