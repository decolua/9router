use super::{
    AWS_PROVIDERS, Extension, OLLAMA_LOCAL, Refreshes, bad, connection_response, failure, response,
    text, valid_specific_data,
};
use crate::{
    db,
    open_sse::providers::{ALL, Provider},
};
use axum::{body::Bytes, extract::State, http::StatusCode, response::Response};
use serde_json::{Value, json};
use sqlx::SqlitePool;

const CONFLICT: &str = "PROVIDER_NAME_CONFLICT";

pub(super) fn registered(input: &str) -> Option<&'static Provider> {
    const CATEGORIES: [&str; 5] = ["free", "freeTier", "oauth", "apikey", "webCookie"];
    let exact = |id: &str| {
        CATEGORIES.iter().rev().find_map(|category| {
            ALL.iter()
                .rev()
                .find(|p| p.category == *category && p.id == id)
        })
    };
    exact(input)
        .or_else(|| {
            let slug = input
                .to_lowercase()
                .split(|c: char| !c.is_ascii_alphanumeric())
                .filter(|part| !part.is_empty())
                .collect::<Vec<_>>()
                .join("-");
            exact(&slug)
        })
        .or_else(|| {
            let name = input.to_lowercase();
            CATEGORIES.iter().find_map(|category| {
                ALL.iter()
                    .find(|p| p.category == *category && p.name.to_lowercase() == name)
            })
        })
}

fn failed() -> Response {
    failure(
        StatusCode::INTERNAL_SERVER_ERROR,
        "Failed to create provider",
    )
}

fn nonzero_number(value: &Value) -> Option<Value> {
    value
        .as_f64()
        .filter(|number| *number != 0.0)
        .map(|_| value.clone())
}

pub(super) const NODE_TYPES: &[(&str, &str)] = &[
    ("openai-compatible-", "OpenAI Compatible node not found"),
    (
        "anthropic-compatible-",
        "Anthropic Compatible node not found",
    ),
    ("custom-embedding-", "Custom Embedding node not found"),
];

pub(super) async fn name_conflict(
    pool: &SqlitePool,
    provider: &str,
    name: &str,
    exclude: Option<&str>,
) -> Result<Option<Response>, sqlx::Error> {
    let id = sqlx::query_scalar::<_, String>(
        "SELECT id FROM providerConnections WHERE provider=? AND authType='apikey' AND name=? AND id IS NOT ? ORDER BY priority,id LIMIT 1",
    )
    .bind(provider)
    .bind(name)
    .bind(exclude)
    .fetch_optional(pool)
    .await?;
    Ok(id.map(|id| {
        let mut message = format!(r#"A connection named "{name}" already exists for provider "{provider}"."#);
        if exclude.is_none() {
            message.push_str(" Pass allowOverwrite: true to replace it.");
        }
        response(StatusCode::CONFLICT, json!({
            "error":message, "code":CONFLICT, "existingId":id, "existingName":name
        }))
    }))
}

fn changed() -> Response {
    response(
        StatusCode::CONFLICT,
        json!({"error":"Provider node changed. Reload and try again.","code":db::NODE_CHANGED}),
    )
}

fn node_error(err: sqlx::Error, missing: &str) -> Response {
    match err {
        sqlx::Error::Protocol(code) if code == db::NODE_MISSING => failure(StatusCode::NOT_FOUND, missing),
        sqlx::Error::Protocol(code) if code == db::NODE_CHANGED => changed(),
        _ => failed(),
    }
}

async fn node_data(
    pool: &SqlitePool,
    id: &str,
    missing: &str,
    version: Option<&str>,
) -> Result<(Value, db::NodeSnapshot), Response> {
    let openai = id.starts_with("openai-compatible-");
    let mut conn = pool.acquire().await.map_err(|_| failed())?;
    let snapshot = db::node_snapshot(&mut conn, id).await.map_err(|e| node_error(e, missing))?;
    if version.is_some_and(|v| v != snapshot.updated_at.as_str()) {
        return Err(changed());
    }
    let node: Value = serde_json::from_str(&snapshot.data).map_err(|_| failed())?;
    if !node.is_object() {
        return Err(failed());
    }
    let mut data = json!({"nodeName":snapshot.name});
    for key in ["prefix", "baseUrl", "apiType"] {
        if (openai || key != "apiType")
            && let Some(value) = node.get(key)
        {
            data[key] = value.clone();
        }
    }
    Ok((data, snapshot))
}

pub(in crate::api::dashboard) async fn create(
    State(pool): State<SqlitePool>,
    refreshes: Option<Extension<Refreshes>>,
    bytes: Bytes,
) -> Response {
    let Ok(body) = serde_json::from_slice::<Value>(&bytes) else {
        return bad("Invalid request body");
    };
    if !body.is_object()
        || [
            "apiKey",
            "name",
            "displayName",
            "defaultModel",
            "testStatus",
            "id",
        ]
        .iter()
        .any(|k| !body[*k].is_null() && !body[*k].is_string())
        || ["priority", "globalPriority"]
            .iter()
            .any(|k| !body[*k].is_null() && !body[*k].is_number())
    {
        return bad("Invalid request body");
    }
    let version = match body.get("nodeUpdatedAt") {
        None => None,
        Some(Value::String(v)) if !v.trim().is_empty() => Some(v.as_str()),
        _ => return bad("Invalid nodeUpdatedAt"),
    };
    let proxy = match super::proxy_fields(&pool, &body, failed).await {
        Ok(fields) => fields,
        Err(error) => return error,
    };
    let Some(input) = text(&body["provider"]) else {
        return bad("Invalid provider");
    };
    let entry = registered(input);
    let provider = entry.map_or(input, |p| p.id);
    let cookie = entry.is_some_and(|p| p.category == "webCookie");
    let node = NODE_TYPES
        .iter()
        .find(|(prefix, _)| provider.starts_with(*prefix));
    if let Some(p) = entry {
        if !matches!(p.category, "apikey" | "freeTier" | "webCookie")
            && !p.auth_modes.contains(&"apikey")
        {
            return bad("Invalid provider");
        }
    } else if node.is_none() {
        return bad("Invalid provider");
    }
    // Only nested provider data survives connection creation.
    if AWS_PROVIDERS.contains(&provider) && super::probes::bedrock_profile_or_sso(&body) {
        return bad("Top-level AWS profile/SSO not supported");
    }
    let specific = &body["providerSpecificData"];
    if body.get("region").is_some_and(|v| specific.get("region") != Some(v))
        || !valid_specific_data(provider, specific)
    {
        return bad("Invalid provider data");
    }
    let profile = AWS_PROVIDERS.contains(&provider) && text(&specific["profile"]).is_some();
    let key = body["apiKey"].as_str().unwrap_or_default();
    if key.trim().is_empty() && provider != OLLAMA_LOCAL && !profile {
        return bad(if cookie {
            "Cookie value is required"
        } else {
            "API Key is required"
        });
    }
    let resolve_project = super::probes::missing_partner_project(provider, key, specific);
    if super::VERTEX_PROVIDERS.contains(&provider) && !resolve_project
        && !super::valid_vertex_key(provider, key, &specific["projectId"], &specific["location"])
    {
        return bad("Invalid Vertex credentials");
    }
    // Keep exact connection names and model IDs; trimming can target a different key.
    let supplied = |field: &str| body[field].as_str().filter(|s| !s.trim().is_empty());
    let default_model = supplied("defaultModel");
    let target = supplied("id");
    if !body["id"].is_null() && target.is_none() {
        return bad("Invalid connection ID");
    }
    let name = supplied("name").or_else(|| supplied("displayName"));
    let name = if target.is_some() { name } else { name.or_else(|| entry.map(|p| p.name)) };
    if target.is_none() && name.is_none() {
        return bad("Name is required");
    }
    let (mut data, snapshot) = if let Some((_, missing)) = node {
        match node_data(&pool, provider, missing, version).await {
            Ok((mut data, snapshot)) => {
                let models = match super::node_models(specific) {
                    Ok(models) => models,
                    Err(error) => return error,
                };
                for (key, value) in models {
                    data[key.as_str()] = value;
                }
                (data, Some(snapshot))
            }
            Err(res) => return res,
        }
    } else if specific.is_null() {
        (json!({}), None)
    } else {
        (specific.clone(), None)
    };
    if provider == OLLAMA_LOCAL {
        let base = [
            &specific["baseUrl"],
            &body["baseUrl"],
            &body["baseURL"],
            &body["ollamaHostUrl"],
        ]
        .into_iter()
        .find(|v| !v.is_null() && *v != "");
        if let Some(value) = base {
            let Some(url) = value.as_str() else {
                return bad("Invalid provider data");
            };
            if !url.trim().is_empty() {
                data["baseUrl"] = json!(url.trim());
            }
        }
    }
    let overwrite = target.is_some() || body["allowOverwrite"] == true || body["overwrite"] == true;
    if let Some(fields) = data.as_object_mut() {
        super::normalize_access_key_id(provider, fields);
        fields.remove("nodeUpdatedAt");
        fields.remove("proxyPoolId");
        if profile || overwrite {
            super::apply_proxy_patch(fields, &body, proxy);
        } else {
            fields.extend(proxy);
        }
    }
    let status = text(&body["testStatus"]).filter(|_| !super::verified_status(&body["testStatus"]));
    let mut row = json!({
        "provider":provider, "authType":if cookie {"cookie"} else {"apikey"}, "name":name, "apiKey":key,
        "priority":nonzero_number(&body["priority"]).unwrap_or_else(|| json!(1)),
        "globalPriority":nonzero_number(&body["globalPriority"]).unwrap_or(Value::Null),
        "defaultModel":default_model, "providerSpecificData":data,
        "allowOverwrite":overwrite
    });
    if resolve_project {
        // An overwrite may inherit proxy settings that are absent from this request.
        if overwrite { return bad("Vertex Partner project ID required for overwrite"); }
        let Ok(settings) = crate::db::get_settings(&pool).await else {
            return failure(StatusCode::INTERNAL_SERVER_ERROR, "Could not load settings");
        };
        if !crate::lib::oauth::RefreshError::direct_probe(&settings, provider, &row)
            || !crate::lib::oauth::RefreshError::direct_probe(&settings, provider, &body)
        {
            return bad("Enter Vertex Partner project ID when using a proxy");
        }
        match super::probes::vertex_probe(key, true).await {
            Ok(Some(project)) => row["providerSpecificData"]["projectId"] = json!(project),
            Ok(None) => return bad("Vertex Partner project ID required"),
            Err(error) => return bad(error),
        }
    }
    if provider == "xiaomi-mimo" {
        use crate::lib::oauth::imports::{Error, validate_mimo_key};
        // Account identity and session fields must not bypass the dedicated import route.
        if specific.as_object().is_some_and(|fields| fields.keys().any(|field| {
            !matches!(field.as_str(), "region" | "enabledModels" | "customModels")
        })) || ["uid", "mimoUserId", "mimoCUserId", "mimoPassToken", "accessToken", "baseUrl", "baseURL"]
            .iter().any(|field| !body[*field].is_null())
        {
            return bad("Invalid Xiaomi MiMo provider data");
        }
        let Some(key) = row["apiKey"].as_str() else { return bad("Invalid Xiaomi MiMo key"); };
        match validate_mimo_key(key).await {
            Ok(Some(_)) => {}
            Ok(None) | Err(Error::Flow(_)) => {
                return failure(StatusCode::BAD_GATEWAY, "Xiaomi MiMo validation unavailable");
            }
            Err(Error::Bad(message)) => return bad(message),
            Err(_) => return failure(StatusCode::UNAUTHORIZED, "API key validation failed"),
        }
    }
    if node.is_some() && target.is_some() && let Some(fields) = row.as_object_mut() {
        for key in ["priority", "globalPriority", "defaultModel"] {
            if body.get(key).is_none() {
                fields.remove(key);
            }
        }
    }
    if let Some(status) = status {
        row["testStatus"] = json!(status);
    }
    match db::create_provider_connection_if_current(&pool, &row, snapshot.as_ref(), target).await {
        Ok(saved) => {
            if let Some(Extension(refreshes)) = refreshes {
                refreshes.enqueue(&saved);
            }
            connection_response(StatusCode::CREATED, saved)
        }
        Err(sqlx::Error::Protocol(code)) if code == db::CONNECTION_CHANGED => {
            failure(StatusCode::CONFLICT, "Connection changed. Reload and try again.")
        }
        Err(sqlx::Error::Protocol(code)) if code == CONFLICT => {
            let Some(name) = name else { return failed(); };
            match name_conflict(&pool, provider, name, None).await {
                Ok(Some(conflict)) => conflict,
                Ok(None) => changed(),
                Err(_) => failed(),
            }
        }
        Err(sqlx::Error::Protocol(code)) if db::AWS_INPUT_ERRORS.contains(&code.as_str()) => bad(&code),
        Err(err) => node_error(err, node.map_or("Provider node not found", |n| n.1)),
    }
}
