use super::*;
use reqwest::{Client, RequestBuilder, header::HeaderValue};

const COPILOT_TOKEN: &str = "https://api.github.com/copilot_internal/v2/token";
const COPILOT_TIMEOUT: Duration = Duration::from_secs(10);
const BUDDY_TIMEOUT: Duration = Duration::from_secs(8);
const CN: &[(&str, &str)] = &[
    ("glm-5.2", "GLM-5.2"),
    ("glm-5.1", "GLM-5.1"),
    ("minimax-m3", "MiniMax-M3"),
    ("hy3", "Hy3"),
    ("hy4-preview", "Hy4-Preview"),
    ("glm-5.3", "GLM-5.3"),
    ("glm-5.3-flash", "GLM-5.3-Flash"),
    ("kimi-k3-1", "Kimi-K3"),
    ("kimi-k2.8-preview", "Kimi-K2.8-Preview"),
    ("deepseek-v4-pro", "DeepSeek-V4-Pro"),
    ("deepseek-v4.1-flash", "DeepSeek-V4.1-Flash"),
];
const INTL: &[(&str, &str)] = &[
    ("glm-5.2", "GLM-5.2"),
    ("glm-5.1", "GLM-5.1"),
    ("glm-5.0-turbo", "GLM-5.0-Turbo"),
    ("glm-5v-turbo", "GLM-5v-Turbo"),
    ("minimax-m3", "MiniMax-M3"),
    ("minimax-m2.7", "MiniMax-M2.7"),
    ("kimi-k2.7", "Kimi-K2.7-Code"),
    ("kimi-k2.6", "Kimi-K2.6"),
    ("kimi-k2.5", "Kimi-K2.5"),
    ("hy3-preview", "Hy3 Preview"),
    ("deepseek-v4-pro", "DeepSeek-V4-Pro"),
    ("deepseek-v4.1-flash", "DeepSeek-V4.1-Flash"),
    ("deepseek-v3-2-volc", "DeepSeek-V3.2"),
];

fn sensitive(value: &str) -> Result<HeaderValue, Problem> {
    let mut h = HeaderValue::from_str(value).map_err(|_| UNAVAILABLE)?;
    h.set_sensitive(true);
    Ok(h)
}
fn checked<'a>(data: &'a Value) -> Result<&'a str, Problem> {
    text(data)
        .filter(|s| s.len() <= 16384 && s.bytes().all(|c| c.is_ascii_graphic()))
        .ok_or(UNAVAILABLE)
}
fn list(data: &Value) -> Result<&[Value], Problem> {
    data.as_array()
        .filter(|rows| rows.len() <= MAX_MODELS)
        .map(Vec::as_slice)
        .ok_or(BAD_LIST)
}
fn copilot(req: RequestBuilder) -> RequestBuilder {
    req.timeout(COPILOT_TIMEOUT)
        .header("user-agent", "GitHubCopilotChat/0.38.0")
        .header("editor-version", "vscode/1.110.0")
        .header("editor-plugin-version", "copilot-chat/0.38.0")
        .header("x-github-api-version", "2025-04-01")
}
fn ide(key: &str) -> &'static str {
    if key == "codebuddy-cn" { "CLI" } else { "IDE" }
}
fn catalog_token<'a>(key: &str, a: &'a Value) -> Result<&'a str, Problem> {
    if key == "github" {
        text(&a["providerSpecificData"]["copilotToken"]).or_else(|| text(&a["accessToken"]))
    } else {
        text(&a["accessToken"]).or_else(|| text(&a["apiKey"]))
    }
    .ok_or(UNAVAILABLE)
}

async fn catalog(pool: &SqlitePool, http: Option<&Client>, url: &Url, key: &str, a: &Value, policy: &NetworkPolicy<'_>) -> Result<Value, Problem> {
    let req = catalog_get(http, policy, url).await?;
    check_catalog_route(pool, a, key, policy).await?;
    let token = catalog_token(key, a)?;
    let request = if key == "github" {
        copilot(req)
            .bearer_auth(token)
            .header("content-type", "application/json")
            .header("copilot-integration-id", "vscode-chat")
    } else {
        let agent = ide(key);
        req.timeout(BUDDY_TIMEOUT)
            .bearer_auth(token)
            .header("x-product", "SaaS")
            .header("user-agent", format!("{agent}/2.108.1 CodeBuddy/2.108.1"))
            .header("x-ide-type", agent)
            .header("x-ide-name", agent)
            .header("x-requested-with", "XMLHttpRequest")
            .header("x-codebuddy-request", "1")
            .header("accept", "application/json")
    };
    response_json(request).await
}
async fn renew(
    pool: &SqlitePool,
    http: Option<&Client>,
    url: &Url,
    key: &str,
    a: &Value,
    policy: &NetworkPolicy<'_>,
) -> Result<Value, Problem> {
    if key == "github" {
        let access = checked(&a["accessToken"])?;
        let endpoint = Url::parse(COPILOT_TOKEN).map_err(|_| INVALID)?;
        let token_http = client(&endpoint, policy, true)
            .await
            .map_err(|_| UNAVAILABLE)?;
        let data = response_json(
            copilot(token_http.get(endpoint))
                .header("accept", "application/json")
                .header("authorization", sensitive(&format!("token {access}"))?),
        )
        .await?;
        let mut extra = a["providerSpecificData"].clone();
        extra["copilotToken"] = json!(checked(&data["token"])?);
        extra["copilotTokenExpiresAt"] = json!(
            data["expires_at"]
                .as_i64()
                .filter(|v| *v > chrono::Utc::now().timestamp())
                .ok_or(UNAVAILABLE)?
        );
        return Ok(json!({"providerSpecificData":extra}));
    }
    let refresh = checked(&a["refreshToken"])?;
    let endpoint = url
        .join("/v2/plugin/auth/token/refresh")
        .map_err(|_| INVALID)?;
    let request = match http {
        Some(client) => client.post(endpoint),
        None => crate::open_sse::lib::refresh_request(policy.proxy.ok_or(UNAVAILABLE)?, &endpoint)
            .await.map_err(|_| UNAVAILABLE)?,
    };
    check_catalog_route(pool, a, key, policy).await?;
    let data = response_json(
        request.timeout(BUDDY_TIMEOUT)
            .header("accept", "application/json")
            .header(
                "user-agent",
                format!("{}/2.63.2 CodeBuddy/2.63.2", ide(key)),
            )
            .header("x-requested-with", "XMLHttpRequest")
            .header("x-domain", url.host_str().ok_or(INVALID)?)
            .header("x-refresh-token", sensitive(refresh)?)
            .header("x-auth-refresh-source", "plugin")
            .header("x-product", "SaaS")
            .json(&json!({})),
    )
    .await?;
    if data["code"] != 0 {
        return Err(UNAVAILABLE);
    }
    let d = &data["data"];
    let mut patch = json!({"accessToken":checked(&d["accessToken"])?});
    if text(&d["refreshToken"]).is_some() {
        patch["refreshToken"] = json!(checked(&d["refreshToken"])?);
    }
    if let Some(seconds) = d["expiresIn"].as_i64().filter(|s| *s > 0) {
        let expires = chrono::TimeDelta::try_seconds(seconds)
            .and_then(|d| chrono::Utc::now().checked_add_signed(d))
            .ok_or(UNAVAILABLE)?;
        patch["expiresAt"] = json!(expires.to_rfc3339());
        patch["expiresIn"] = json!(seconds);
    }
    Ok(patch)
}
fn strings(v: &Value) -> Vec<&str> {
    v.as_array()
        .into_iter()
        .flatten()
        .filter_map(text)
        .filter(|s| !s.trim().is_empty() && !s.chars().any(char::is_control))
        .collect()
}
fn buddy(key: &str, data: &Value) -> Result<(Value, Value), Problem> {
    let raw = data.get("data").filter(|d| !d.is_null()).unwrap_or(data);
    let mut rows = vec![];
    let mut meta = vec![];
    let mut seen = HashSet::new();
    for m in list(&raw["models"])? {
        let Some(id) =
            text(&m["id"]).filter(|id| !id.trim().is_empty() && !id.chars().any(char::is_control))
        else {
            continue;
        };
        if matches!(id, "default" | "glm-5.0" | "glm-4.7" | "hy4-preview-x")
            || m["supportsToolCall"] != true
            || excluded(m)
        {
            continue;
        }
        let Some(mut context) = m["maxInputTokens"].as_u64().filter(|v| *v > 0) else {
            continue;
        };
        let Some(output) = m["maxOutputTokens"].as_u64().filter(|v| *v > 0) else {
            continue;
        };
        if id == "kimi-k2.8-preview" {
            context = 300_000;
        }
        let name = text(&m["name"]).unwrap_or(id);
        let vision = m["supportsImages"] == true;
        let reasoning = m["supportsReasoning"] == true;
        let disable = !reasoning
            || m["reasoning"]["canDisableThinking"]
                .as_bool()
                .unwrap_or(m["onlyReasoning"] != true);
        let efforts = strings(&m["reasoning"]["supportedEfforts"]);
        let levels = (reasoning && !efforts.is_empty()).then_some(efforts);
        meta.push(json!({"id":id,"name":name,"aliases":strings(&m["aliases"]),"caps":{"tools":true,"vision":vision,"reasoning":reasoning,"thinkingFormat":reasoning.then_some("openai"),"thinkingCanDisable":disable,"contextWindow":context,"maxOutput":output},"thinkingLevels":levels}));
        rows.push(json!({"id":id,"name":name,"isVL":vision,"isReasoning":reasoning,"thinkingCanDisable":disable,"contextLength":context,"maxOutputTokens":output,"thinking_levels":levels}));
        seen.insert(id);
    }
    if !rows.is_empty() {
        let legacy = if key == "codebuddy-cn" { CN } else { INTL };
        for &(id, name) in legacy {
            if !seen.insert(id) {
                continue;
            }
            let mut row = json!({"id":id,"name":name});
            if let Some(entry) = meta.iter().rev().find(|entry| {
                entry["aliases"]
                    .as_array()
                    .is_some_and(|aliases| aliases.iter().any(|alias| alias == id))
            }) {
                row["isVL"] = entry["caps"]["vision"].clone();
                row["contextLength"] = entry["caps"]["contextWindow"].clone();
                row["isReasoning"] = entry["caps"]["reasoning"].clone();
                row["thinkingCanDisable"] = entry["caps"]["thinkingCanDisable"].clone();
                row["thinking_levels"] = entry["thinkingLevels"].clone();
            }
            rows.push(row);
        }
    }
    Ok((Value::Array(rows), Value::Array(meta)))
}
fn identifier(v: &Value) -> Option<String> {
    text(v)
        .or_else(|| text(&v[0]))
        .or_else(|| text(&v["id"]))
        .map(str::to_owned)
        .or_else(|| v.as_u64().map(|n| n.to_string()))
}
async fn zed(http: &Client, url: &Url, a: &Value) -> Result<Value, Problem> {
    let extra = &a["providerSpecificData"];
    let uid = identifier(&extra["userId"]).ok_or(UNAVAILABLE)?;
    let auth = sensitive(&format!("{uid} {}", checked(&a["accessToken"])?))?;
    let user = |req: RequestBuilder| {
        let req = req
            .header("accept", "application/json")
            .header("authorization", auth.clone());
        if let Some(system) = text(&extra["systemId"]) {
            req.header("x-zed-system-id", system)
        } else {
            req
        }
    };
    let org = if let Some(org) =
        identifier(&extra["organizationId"]).or_else(|| identifier(&extra["defaultOrganizationId"]))
    {
        org
    } else {
        let me = response_json(user(
            http.get(url.join("/client/users/me").map_err(|_| INVALID)?),
        ))
        .await?;
        identifier(&me["default_organization_id"])
            .or_else(|| identifier(&me["defaultOrganizationId"]))
            .or_else(|| {
                let orgs = me["organizations"].as_array()?;
                identifier(
                    &orgs
                        .iter()
                        .find(|x| x["is_personal"] == true)
                        .or_else(|| orgs.first())?["id"],
                )
            })
            .ok_or(UNAVAILABLE)?
    };
    let endpoint = url.join("/client/llm_tokens").map_err(|_| INVALID)?;
    let mut issued = vec![];
    for attempt in 0..2 {
        let grant =
            response_json(user(http.post(endpoint.clone())).json(&json!({"organization_id":org})))
                .await?;
        let t = &grant["token"];
        let token = text(t)
            .or_else(|| text(&t[0]))
            .or_else(|| text(&t["value"]))
            .ok_or(UNAVAILABLE)?;
        issued.push(token.to_owned());
        let res = http
            .get(url.clone())
            .bearer_auth(token)
            .header("accept", "application/json")
            .header("x-zed-client-supports-x-ai", "true")
            .send()
            .await
            .map_err(|_| UNAVAILABLE)?;
        if attempt == 0
            && (res.status() == StatusCode::UNAUTHORIZED
                || ["x-zed-expired-token", "x-zed-outdated-token"]
                    .iter()
                    .any(|k| res.headers().contains_key(*k)))
        {
            continue;
        }
        let data: Value = serde_json::from_slice(&bounded(res).await?).map_err(|_| BAD_LIST)?;
        let mut rows = vec![];
        for m in list(&data["models"])? {
            let Some(id) = identifier(&m["id"]) else {
                continue;
            };
            if m["is_disabled"] == true || excluded(m) {
                continue;
            }
            let mut row = json!({"id":id,"name":text(&m["display_name"]).or_else(||text(&m["displayName"])).unwrap_or(&id),"provider":m["provider"],"supportedEffortLevels":strings(if m["supported_effort_levels"].is_null(){&m["supportedEffortLevels"]}else{&m["supported_effort_levels"]})});
            for (from, to, alt) in [
                ("max_token_count", "contextLength", "maxTokenCount"),
                (
                    "max_token_count_in_max_mode",
                    "contextLengthInMaxMode",
                    "maxTokenCountInMaxMode",
                ),
                ("max_output_tokens", "maxOutputTokens", "maxOutputTokens"),
            ] {
                row[to] = json!(
                    m[from]
                        .as_u64()
                        .or_else(|| m[alt].as_u64())
                        .filter(|v| *v > 0)
                );
            }
            for (from, to) in [
                ("supports_tools", "supportsTools"),
                ("supports_images", "supportsImages"),
                ("supports_thinking", "supportsThinking"),
                ("supports_disabling_thinking", "supportsDisablingThinking"),
                ("supports_fast_mode", "supportsFastMode"),
                (
                    "supports_server_side_compaction",
                    "supportsServerSideCompaction",
                ),
                ("supports_streaming_tools", "supportsStreamingTools"),
                ("supports_parallel_tool_calls", "supportsParallelToolCalls"),
            ] {
                row[to] = json!(m[from] == true);
            }
            if row["supportsTools"] == true {
                row["capabilities"] = json!({"tools":true});
            }
            rows.push(row);
        }
        let rows = Value::Array(rows);
        if issued.iter().any(|t| reflects_secret(&rows, t)) {
            return Err(UNAVAILABLE);
        }
        return Ok(rows);
    }
    Err(UNAVAILABLE)
}
pub(super) fn reflected(entry: &Value, a: &Value) -> bool {
    [
        &a["accessToken"],
        &a["apiKey"],
        &a["refreshToken"],
        &a["providerSpecificData"]["copilotToken"],
    ]
    .into_iter()
    .filter_map(text)
    .any(|t| reflects_secret(entry, t))
}
pub(super) async fn resolve(
    pool: &SqlitePool,
    key: &str,
    a: &mut Value,
    http: Option<&Client>,
    url: Url,
    policy: &NetworkPolicy<'_>,
) -> Result<Value, Problem> {
    let before = a.clone();
    let (rows, metadata) = if key == "zed" {
        (zed(http.ok_or(UNAVAILABLE)?, &url, a).await?, Value::Null)
    } else {
        let data = match catalog(pool, http, &url, key, a, policy).await {
            Err((StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN, HTTP_ERROR)) => {
                check_current(pool, a).await?;
                // Forced refresh must not rotate the primary GitHub grant for a catalog request.
                if key == "github"
                    && a["authType"] == "oauth"
                    && a["refreshToken"].is_null()
                    && text(&a["apiKey"]).is_none()
                    && policy.proxy.is_none()
                {
                    use crate::lib::oauth::{RefreshError, check_and_refresh_token};
                    checked(&a["accessToken"])?;
                    match check_and_refresh_token(pool, a, true).await {
                        Ok(true) => {}
                        Err(RefreshError::Conflict) => return Err(CHANGED),
                        _ => return Err(UNAVAILABLE),
                    }
                    let id = text(&a["id"]).ok_or(CHANGED)?;
                    let next = db::get_provider_connection_by_id(pool, id)
                        .await
                        .map_err(|_| UNAVAILABLE)?
                        .ok_or(CHANGED)?;
                    let mut expected = a.clone();
                    expected["updatedAt"] = next["updatedAt"].clone();
                    for field in ["copilotToken", "copilotTokenExpiresAt"] {
                        expected["providerSpecificData"][field] =
                            next["providerSpecificData"][field].clone();
                    }
                    if expected != next {
                        return Err(CHANGED);
                    }
                    checked(&next["providerSpecificData"]["copilotToken"])?;
                    *a = next;
                } else {
                    let patch = renew(pool, http, &url, key, a, policy).await?;
                    *a = db::update_provider_connection_if_current(
                        pool,
                        text(&a["id"]).ok_or(CHANGED)?,
                        &patch,
                        Some(a),
                    )
                    .await
                    .map_err(|_| UNAVAILABLE)?
                    .ok_or(CHANGED)?;
                }
                if catalog_token(key, a)? == catalog_token(key, &before)? {
                    return Err(UNAVAILABLE);
                }
                check_current(pool, a).await?;
                catalog(pool, http, &url, key, a, policy).await?
            }
            other => other?,
        };
        if key == "github" {
            let mut rows = vec![];
            for m in list(&data["data"])? {
                if m["capabilities"]["type"] != "chat"
                    || (!m["policy"].is_null() && m["policy"]["state"] != "enabled")
                    || excluded(m)
                {
                    continue;
                }
                if let Some(id) = text(&m["id"]) {
                    rows.push(json!({"id":id,"name":text(&m["name"]).unwrap_or(id)}));
                }
            }
            (Value::Array(rows), Value::Null)
        } else {
            buddy(key, &data)?
        }
    };
    check_catalog_route(pool, a, key, policy).await?;
    let mut entry = json!({"models":normalize(key,rows)?});
    if !metadata.is_null() {
        entry["metadata"] = metadata;
    }
    if reflected(&entry, &before) || reflected(&entry, a) {
        return Err(UNAVAILABLE);
    }
    Ok(entry)
}
