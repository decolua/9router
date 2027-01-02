use super::{
    Bytes, Map, Path, Response, SqlitePool, State, StatusCode, Value, bad, db, failure, json,
    response,
};
use crate::open_sse::executors::provider_overrides::{self, canonical};

// Public transport defaults absent from the Rust provider registry.
fn builtin(id: &str) -> Value {
    match id {
        "glm" | "kimi" | "minimax" | "minimax-cn" => {
            json!({"Anthropic-Version": "2023-06-01", "Anthropic-Beta": "claude-code-20250219,interleaved-thinking-2025-05-14"})
        }
        "antigravity" => json!({"User-Agent":"antigravity/hub/2.33.0 darwin/arm64"}),
        "claude" => {
            json!({"Anthropic-Version": "2023-06-01", "Anthropic-Beta": provider_overrides::CLAUDE_BETA, "Anthropic-Dangerous-Direct-Browser-Access": "true", "User-Agent":"claude-cli/2.1.337 (external, cli)", "X-App": "cli", "X-Stainless-Retry-Count": "0", "X-Stainless-Runtime-Version": "v26.12.1", "X-Stainless-Package-Version": "0.128.0", "X-Stainless-Runtime": "node", "X-Stainless-Lang": "js", "X-Stainless-Arch": "arm64", "X-Stainless-Os": "MacOS", "X-Stainless-Timeout": "600"})
        }
        "kiro" => {
            json!({"Content-Type": "application/json", "Accept": "application/vnd.amazon.eventstream"})
        }
        "cline" | "clinepass" => json!({"HTTP-Referer": "https://cline.bot", "X-Title": "Cline"}),
        "openrouter" | "api-airforce" => {
            json!({"HTTP-Referer": "https://endpoint-proxy.local", "X-Title": "Endpoint Proxy"})
        }
        "chatgpt" => json!({"User-Agent": "9Router"}),
        "codebuddy-cn" => {
            json!({"User-Agent": "CLI/2.108.1 CodeBuddy/2.108.1", "X-Product": "SaaS", "X-IDE-Type": "CLI", "X-IDE-Name": "CLI", "x-requested-with": "XMLHttpRequest", "x-codebuddy-request": "1"})
        }
        "codebuddy-intl" => {
            json!({"User-Agent": "IDE/2.108.1 CodeBuddy/2.108.1", "X-Product": "SaaS", "X-IDE-Type": "IDE", "X-IDE-Name": "IDE", "x-requested-with": "XMLHttpRequest", "x-codebuddy-request": "1"})
        }
        "minimax-code" | "minimax-code-global" => {
            json!({"User-Agent": "MiniMaxAgent", "X-Mavis-Agent-Id": "main"})
        }
        "commandcode" => {
            json!({"User-Agent": "cli", "x-command-code-version": "1.96.1", "x-cli-environment": "production", "x-cli-surface": "cli", "x-taste-learning": "false"})
        }
        "grok-cli" => {
            json!({"User-Agent": "grok-shell/1.0.44 (linux; x86_64)", "x-grok-client-identifier": "grok-shell", "x-grok-client-version": "1.0.44"})
        }
        "kimchi" => json!({"User-Agent": "kimchi/0.1.50"}),
        "google-ai-plan" => json!({"User-Agent": "opencode/2.5.1"}),
        "anthropic" => {
            json!({"anthropic-version": "2023-06-01", "Anthropic-Beta": "claude-code-20250219,interleaved-thinking-2025-05-14"})
        }
        "cursor" => {
            json!({"connect-accept-encoding": "gzip", "connect-protocol-version": "1", "Content-Type": "application/connect+proto", "User-Agent": "connect-es/1.6.1"})
        }
        "zed" => json!({"content-type": "application/json"}),
        "github" => {
            json!({"copilot-integration-id": "vscode-chat", "editor-version": "vscode/1.110.0", "editor-plugin-version": "copilot-chat/0.38.0", "user-agent": "GitHubCopilotChat/0.38.0", "openai-intent": "conversation-panel", "x-github-api-version": "2025-04-01", "x-vscode-user-agent-library-version": "electron-fetch", "X-Initiator": "user", "Accept": "application/json", "Content-Type": "application/json"})
        }
        "codex" => {
            json!({"originator": "codex_cli_rs", "User-Agent": "codex_cli_rs/0.177.1", "version": "0.177.1"})
        }
        "opencode" => json!({"x-opencode-client": "desktop"}),
        _ => json!({}),
    }
}

pub(super) async fn get(State(pool): State<SqlitePool>, Path(id): Path<String>) -> Response {
    let Some(canonical_id) = canonical(&id) else {
        return bad("Invalid provider id");
    };
    let Ok(settings) = db::get_settings(&pool).await else {
        return failure(StatusCode::INTERNAL_SERVER_ERROR, "Failed to get overrides");
    };
    let headers = provider_overrides::headers(&settings, &id);
    response(
        StatusCode::OK,
        json!({"headers":headers,"builtinHeaders":builtin(canonical_id)}),
    )
}

async fn save(pool: &SqlitePool, id: &str, headers: &Map<String, Value>) -> sqlx::Result<()> {
    // Lock before reading so simultaneous edits to different providers are preserved.
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let raw: Option<String> = sqlx::query_scalar("SELECT data FROM settings WHERE id=1")
        .fetch_optional(&mut *tx)
        .await?;
    let mut settings: Map<String, Value> = serde_json::from_str(raw.as_deref().unwrap_or("{}"))
        .map_err(|e| sqlx::Error::Decode(Box::new(e)))?;
    let entry = settings
        .entry("providerOverrides")
        .or_insert_with(|| json!({}));
    if entry.is_null() {
        *entry = json!({});
    }
    let overrides = entry
        .as_object_mut()
        .ok_or_else(|| sqlx::Error::Protocol("Invalid settings".into()))?;
    if headers.is_empty() {
        overrides.remove(id);
    } else {
        overrides.insert(id.to_owned(), json!({"headers":headers}));
    }
    sqlx::query("INSERT INTO settings(id,data) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data").bind(Value::Object(settings).to_string()).execute(&mut *tx).await?;
    tx.commit().await
}

pub(super) async fn put(
    State(pool): State<SqlitePool>,
    Path(id): Path<String>,
    bytes: Bytes,
) -> Response {
    let Some(id) = canonical(&id) else {
        return bad("Invalid provider id");
    };
    let Ok(Value::Object(mut body)) = serde_json::from_slice(&bytes) else {
        return bad("Invalid request body");
    };
    let mut headers = match body.remove("headers") {
        None | Some(Value::Null) => Map::new(),
        Some(Value::Object(h)) => h,
        _ => return bad("headers must be an object"),
    };
    headers.retain(|_, v| !v.is_null() && v.as_str() != Some(""));
    if let Err(e) = provider_overrides::validate(id, &headers) {
        return bad(&e);
    }
    if save(&pool, id, &headers).await.is_err() {
        return failure(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to save overrides",
        );
    }
    response(StatusCode::OK, json!({"headers":headers}))
}
