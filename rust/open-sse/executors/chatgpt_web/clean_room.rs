// Login-page clean-room fallback (port of adapter.js createDefaultSession /
// executeChatGptWebCleanRoom and browserSession.js start/submitPrompt).
//
// A real (headless) Chrome page seeded with the connection's cookies and
// localStorage runs the turn through the first-party bridge.

use super::browser_session::{parse_direct_conversation, require_first_party_url};
use super::first_party::{FirstPartyAttachment, FirstPartyModel, TurnInput, execute_first_party_turn};
use super::{Error, browser, request, storage, tools};
use crate::open_sse::browser::{self as cdp, Browser, Context, Cookie, Page};
use crate::open_sse::lib::NetworkPolicy;
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const CHATGPT_WEB_PAGE_URL: &str = "https://chatgpt.com/?temporary-chat=true";
const PAGE_OPEN_TIMEOUT_MS: u64 = 30_000;
const TURN_TIMEOUT: Duration = Duration::from_secs(180);

struct Session {
    browser: Arc<Browser>,
    context: Context,
    page: Page,
}

impl Session {
    async fn close(self) {
        self.page.close().await;
        self.context.close().await;
        self.browser.close().await;
    }
}

fn optional_string(value: &Value) -> Option<String> {
    value
        .as_str()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

fn connection_id(credentials: &Value) -> Option<String> {
    optional_string(&credentials["connectionId"]).or_else(|| optional_string(&credentials["id"]))
}

fn context_cookies(storage_state: &Value) -> Vec<Cookie> {
    storage_state["cookies"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|cookie| {
            let name = cookie["name"].as_str()?.to_string();
            let value = cookie["value"].as_str()?.to_string();
            let domain = cookie["domain"].as_str()?.to_string();
            Some(Cookie {
                name,
                value,
                domain,
                path: cookie["path"].as_str().unwrap_or("/").to_string(),
                secure: cookie["secure"] == Value::Bool(true),
                http_only: cookie["httpOnly"] == Value::Bool(true),
                same_site: cookie["sameSite"].as_str().map(str::to_string),
            })
        })
        .collect()
}

/// Seeds localStorage from the stored origins on first paint of each origin.
fn storage_init_script(storage_state: &Value) -> Option<String> {
    let mut origins = Vec::new();
    for origin in storage_state["origins"].as_array().into_iter().flatten() {
        let Some(name) = origin["origin"].as_str() else { continue };
        let entries: Vec<Value> = origin["localStorage"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|entry| {
                Some(json!({
                    "name": entry["name"].as_str()?,
                    "value": entry["value"].as_str()?,
                }))
            })
            .collect();
        if entries.is_empty() {
            continue;
        }
        origins.push(json!({"origin": name, "entries": entries}));
    }
    if origins.is_empty() {
        return None;
    }
    Some(format!(
        "(() => {{ const stores = {}; const origin = location.origin; \
         for (const store of stores) {{ if (store.origin !== origin) continue; \
         for (const entry of store.entries) {{ try {{ const current = localStorage.getItem(entry.name); \
         if (current === null) localStorage.setItem(entry.name, entry.value); }} catch {{}} }} }} }})()",
        Value::Array(origins)
    ))
}

fn selection_from(selection: &request::ModelSelection) -> FirstPartyModel {
    match selection {
        request::ModelSelection::Free { think_enabled } => {
            FirstPartyModel::Free { think_enabled: *think_enabled }
        }
        request::ModelSelection::Picker { model_label, effort_index } => FirstPartyModel::Picker {
            model_label,
            effort_index: *effort_index,
        },
    }
}

fn turn_attachments(attachments: &[super::attachments::ResolvedAttachment]) -> Vec<FirstPartyAttachment> {
    attachments
        .iter()
        .map(|attachment| FirstPartyAttachment {
            is_image: attachment.kind == super::attachments::AttachmentKind::Image,
            name: attachment.name.clone(),
            mime_type: attachment.mime_type.clone(),
            data: attachment.data.clone(),
            width: attachment.width,
            height: attachment.height,
        })
        .collect()
}

async fn open_session(
    storage_state: &Value,
    user_agent: Option<&str>,
    chrome_path: Option<&str>,
) -> Result<Session, Error> {
    let browser = cdp::launch_exec(true, chrome_path, &[])
        .await
        .map_err(|error| Error::Message(error.message))?;
    let context = match browser.new_context(user_agent).await {
        Ok(context) => context,
        Err(error) => {
            browser.close().await;
            return Err(Error::Message(error.message));
        }
    };
    let page = context.new_page();
    let prepared: Result<(), Error> = async {
        context
            .add_cookies(&context_cookies(storage_state))
            .await
            .map_err(|error| Error::Message(error.message))?;
        if let Some(script) = storage_init_script(storage_state) {
            page.add_init_script(&script)
                .await
                .map_err(|error| Error::Message(error.message))?;
        }
        page.navigate(CHATGPT_WEB_PAGE_URL, PAGE_OPEN_TIMEOUT_MS)
            .await
            .map_err(|error| Error::Message(error.message))?;
        let current = page.url().await;
        require_first_party_url(&current).map_err(Error::Message)?;
        Ok(())
    }
    .await;
    match prepared {
        Ok(()) => Ok(Session { browser, context, page }),
        Err(error) => {
            page.close().await;
            context.close().await;
            browser.close().await;
            Err(error)
        }
    }
}

/// Port of executeChatGptWebCleanRoom: one browser turn plus the OpenAI response.
pub(super) async fn run(
    model: &str,
    body: &Value,
    stream: bool,
    credentials: &Value,
    policy: &NetworkPolicy<'_>,
    cancel: Option<&CancellationToken>,
) -> Result<reqwest::Response, Error> {
    let prepared = request::prepare_browser_request(model, body).map_err(Error::Message)?;
    let attachments =
        super::attachments::resolve_attachments(&prepared.attachments).map_err(Error::Message)?;
    let storage_state = storage::read_storage_state(credentials).map_err(Error::Message)?;
    if connection_id(credentials).is_none() {
        return Err(Error::Message(
            "ChatGPT Web clean-room adapter requires a connection ID".into(),
        ));
    }
    let provider_data = &credentials["providerSpecificData"];
    let user_agent = optional_string(&provider_data["customUserAgent"]);
    let chrome_path = browser::resolve_chatgpt_web_chrome_executable(
        optional_string(&provider_data["chromeExecutablePath"]).as_deref(),
    );
    let plugin_hints = request::resolve_plugin_hints(provider_data.get("pluginHints"));
    if cancel.is_some_and(CancellationToken::is_cancelled) {
        return Err(Error::Message("ChatGPT Web browser turn aborted".into()));
    }
    // Node races the whole turn (page open included) against the timeout.
    let turn_attachments = turn_attachments(&attachments);
    let selection = selection_from(&prepared.selection);
    let attempt = async {
        let session = open_session(&storage_state, user_agent.as_deref(), chrome_path.as_deref()).await?;
        let outcome = execute_first_party_turn(
            &session.page,
            TurnInput {
                prompt: &prepared.prompt,
                attachments: &turn_attachments,
                selection: &selection,
                plugin_hints: &plugin_hints,
            },
            policy,
            cancel,
        )
        .await
        .map_err(Error::Message);
        session.close().await;
        outcome
    };
    let sse = match tokio::time::timeout(TURN_TIMEOUT, attempt).await {
        Ok(result) => result?,
        Err(_) => {
            return Err(Error::Message("ChatGPT Web browser turn timed out".into()));
        }
    };
    let result = parse_direct_conversation(&sse).map_err(Error::Message)?;
    if !prepared.has_tools {
        return Ok(super::build_openai_response(model, &result.text, stream));
    }
    let buffered = super::completion_value(model, &result.text);
    let meta = tools::ToolModeMeta {
        id_seed: "cgpt",
        cid: format!("chatcmpl-{}", Uuid::new_v4()),
        created: chrono::Utc::now().timestamp(),
        model,
    };
    Ok(tools::build_tool_mode_response(
        buffered,
        &prepared.requested_tools.unwrap_or(Value::Null),
        prepared.nonce.as_deref(),
        stream,
        &meta,
    ))
}
