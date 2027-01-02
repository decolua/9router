// ChatGPT Web first-party in-page request executor
// (port of chatgpt-web/firstParty.js).
//
// The page's own module solves Sentinel, Turnstile, proof-of-work and conduit
// preparation; this module discovers its exports by semantic markers, bridges
// them onto `window`, and drives `/f/conversation` through that bridge.

use crate::open_sse::browser::Page;
use crate::open_sse::lib::{NetworkPolicy, client};
use reqwest::Method;
use reqwest::header::{ACCEPT, CONTENT_TYPE, HeaderValue};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use url::Url;
use uuid::Uuid;

const CHATGPT_ORIGIN: &str = "https://chatgpt.com";
pub(super) const FIRST_PARTY_BRIDGE_KEY: &str = "__ninerouterChatGptFirstPartyV1";
const FIRST_PARTY_ABORT_KEY: &str = "__ninerouterChatGptAbortV1";
const FIRST_PARTY_REQUEST_KEY: &str = "__ninerouterChatGptRequestV1";
const MAX_ASSET_SOURCE_BYTES: usize = 24 * 1024 * 1024;
const MAX_CONVERSATION_RESPONSE_BYTES: usize = 16 * 1024 * 1024;
const ASSET_FETCH_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_DISCOVERY_ASSETS: usize = 512;
const MODULE_DISCOVERY_TIMEOUT: Duration = Duration::from_secs(15);
const MODULE_DISCOVERY_POLL: Duration = Duration::from_millis(250);
const BRIDGE_EVAL_TIMEOUT: Duration = Duration::from_secs(60);
const REQUEST_EVAL_TIMEOUT: Duration = Duration::from_secs(180);
const EVAL_TIMEOUT: Duration = Duration::from_secs(30);

/// Attachment already decoded by the caller (mirrors resolveChatGptWebAttachments output).
#[derive(Clone, Debug)]
pub(super) struct FirstPartyAttachment {
    pub(super) is_image: bool,
    pub(super) name: String,
    pub(super) mime_type: String,
    pub(super) data: Vec<u8>,
    pub(super) width: Option<u32>,
    pub(super) height: Option<u32>,
}

#[derive(Clone, Copy, Debug)]
pub(super) enum FirstPartyModel {
    Free { think_enabled: bool },
    Picker { model_label: &'static str, effort_index: u8 },
}

/// Mirrors directModel() in firstParty.js.
fn direct_model(selection: FirstPartyModel) -> (String, bool) {
    match selection {
        FirstPartyModel::Free { think_enabled } => ("auto".to_string(), think_enabled),
        FirstPartyModel::Picker { model_label, effort_index } => {
            let base = if model_label == "GPT-5.6 Sol" { "gpt-5-6" } else { "gpt-5-5" };
            if effort_index == 4 {
                (format!("{base}-pro"), false)
            } else {
                (base.to_string(), effort_index > 0)
            }
        }
    }
}

async fn fetch_client(url: &Url, policy: &NetworkPolicy<'_>) -> Result<reqwest::Client, String> {
    client(url, policy, true)
        .await
        .map_err(|_| format!("ChatGPT Web first-party request could not be sent"))
}

fn sensitive(value: &str) -> Result<HeaderValue, String> {
    let mut header = HeaderValue::from_str(value)
        .map_err(|_| "ChatGPT Web first-party request could not be sent".to_string())?;
    header.set_sensitive(true);
    Ok(header)
}

#[derive(Clone, Debug)]
struct Contract {
    finalize_requirements: String,
    proof_manager: String,
    turnstile_manager: String,
    request_client: String,
    build_sentinel_headers: String,
    resolve_integrity: Option<String>,
    resolve_integrity_module: Option<String>,
}

fn is_ident_start(byte: u8) -> bool {
    byte.is_ascii_alphabetic() || byte == b'_' || byte == b'$'
}

fn is_ident_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'$'
}

fn parse_ident(source: &str, at: usize) -> Option<&str> {
    let bytes = source.as_bytes();
    if at >= bytes.len() || !is_ident_start(bytes[at]) {
        return None;
    }
    let mut end = at + 1;
    while end < bytes.len() && is_ident_byte(bytes[end]) {
        end += 1;
    }
    source.get(at..end)
}

fn ident_before(source: &str, at: usize) -> Option<&str> {
    let bytes = source.as_bytes();
    let mut end = at;
    while end > 0 && is_ident_byte(bytes[end - 1]) {
        end -= 1;
    }
    if end == at || !is_ident_start(bytes[end]) {
        return None;
    }
    source.get(end..at)
}

fn find_from(source: &str, needle: &str, from: usize) -> Option<usize> {
    if from >= source.len() {
        return None;
    }
    source[from..].find(needle).map(|index| from + index)
}

fn parse_finalize_function(source: &str) -> Option<String> {
    let mut search = 0;
    while let Some(position) = find_from(source, "function ", search) {
        search = position + 1;
        let at = position + "function ".len();
        let Some(local) = parse_ident(source, at) else { continue };
        let rest = &source[at + local.len()..];
        let Some(mut rest) = rest.strip_prefix("(e=!1,t=`none`") else { continue };
        if let Some(after) = rest.strip_prefix(",n=") {
            let Some(name) = parse_ident(after, 0) else { continue };
            rest = &after[name.len()..];
            if let Some(after) = rest.strip_prefix('.') {
                let Some(field) = parse_ident(after, 0) else { continue };
                rest = &after[field.len()..];
            }
        }
        let Some(rest) = rest.strip_prefix("){return ") else { continue };
        let Some(returned) = parse_ident(rest, 0) else { continue };
        let rest = &rest[returned.len()..];
        let Some(rest) = rest.strip_prefix("(`finalized`,e,t") else { continue };
        let rest = rest.strip_prefix(",n").unwrap_or(rest);
        if rest.starts_with(")}") {
            return Some(local.to_string());
        }
    }
    None
}

fn parse_enforcement(source: &str) -> Option<(String, String)> {
    const NEEDLE: &str = "Promise.all([";
    const FORCE: &str = ".getEnforcementToken(t,{forceSync:!0}),";
    const PLAIN: &str = ".getEnforcementToken(t)])";
    let mut search = 0;
    while let Some(position) = find_from(source, NEEDLE, search) {
        search = position + 1;
        let rest = &source[position + NEEDLE.len()..];
        let Some(proof) = parse_ident(rest, 0) else { continue };
        let Some(rest) = rest[proof.len()..].strip_prefix(FORCE) else { continue };
        let Some(turnstile) = parse_ident(rest, 0) else { continue };
        if rest[turnstile.len()..].starts_with(PLAIN) {
            return Some((proof.to_string(), turnstile.to_string()));
        }
    }
    None
}

fn parse_request_client(source: &str) -> Option<String> {
    const NEEDLE: &str = ".safePost(`/sentinel/chat-requirements/prepare`";
    let position = source.find(NEEDLE)?;
    ident_before(source, position).map(str::to_string)
}

fn parse_request_client_loose(source: &str) -> Option<String> {
    if let Some(found) = parse_request_client(source) {
        return Some(found);
    }
    for method in [".safePost(", ".post("] {
        let mut search = 0;
        while let Some(position) = find_from(source, method, search) {
            search = position + 1;
            let after = position + method.len();
            let rest = &source[after..];
            if let Some(rest) = rest.strip_prefix('`').or_else(|| rest.strip_prefix('"'))
                && rest.starts_with("/sentinel/chat-requirements/prepare")
            {
                return ident_before(source, position).map(str::to_string);
            }
        }
    }
    None
}

fn parse_header_builder(source: &str) -> Option<String> {
    const TAIL: &str = "(e,t,n,r,i,a){let o={};return e?.token?o[`OpenAI-Sentinel-Chat-Requirements-Token`]";
    let mut search = 0;
    while let Some(position) = find_from(source, "function ", search) {
        search = position + 1;
        let at = position + "function ".len();
        let Some(local) = parse_ident(source, at) else { continue };
        if source[at + local.len()..].starts_with(TAIL) {
            return Some(local.to_string());
        }
    }
    None
}

fn parse_header_builder_loose(source: &str) -> Option<String> {
    if let Some(found) = parse_header_builder(source) {
        return Some(found);
    }
    const NEEDLE: &str = "OpenAI-Sentinel-Chat-Requirements-Token";
    let position = source.find(NEEDLE)?;
    let window_start = position.saturating_sub(1200);
    let window = source.get(window_start..position)?;
    let boundary = window.rfind(';').map(|index| index + 1).unwrap_or(0);
    let segment = &window[boundary..];
    let assign = segment.find('=')?;
    let before = segment[..assign].trim_end();
    let start = before
        .bytes()
        .rev()
        .take_while(|byte| is_ident_byte(*byte))
        .count();
    let local = &before[before.len() - start..];
    (!local.is_empty() && parse_ident(local, 0) == Some(local)).then(|| local.to_string())
}

fn exported_name(source: &str, local: &str) -> Option<String> {
    let export_start = source.rfind("export{")?;
    let block = source.get(export_start + "export{".len()..)?;
    let mut search = 0;
    while let Some(position) = find_from(block, local, search) {
        search = position + 1;
        let before_ok = position == 0
            || block.as_bytes().get(position - 1) == Some(&b',');
        if !before_ok {
            continue;
        }
        let after = &block[position + local.len()..];
        let Some(after) = after.strip_prefix(" as ") else { continue };
        if let Some(export) = parse_ident(after, 0) {
            return Some(export.to_string());
        }
    }
    None
}

fn parse_contract(source: &str) -> Result<Contract, String> {
    let finalize_local = parse_finalize_function(source)
        .ok_or_else(|| "ChatGPT Web first-party module contract was not found".to_string())?;
    let (proof_local, turnstile_local) = parse_enforcement(source)
        .ok_or_else(|| "ChatGPT Web first-party module contract was not found".to_string())?;
    let request_client_local = parse_request_client(source)
        .ok_or_else(|| "ChatGPT Web first-party module contract was not found".to_string())?;
    let header_local = parse_header_builder(source)
        .ok_or_else(|| "ChatGPT Web first-party module contract was not found".to_string())?;
    let contract = Contract {
        finalize_requirements: exported_name(source, &finalize_local).unwrap_or_default(),
        proof_manager: exported_name(source, &proof_local).unwrap_or_default(),
        turnstile_manager: exported_name(source, &turnstile_local).unwrap_or_default(),
        request_client: exported_name(source, &request_client_local).unwrap_or_default(),
        build_sentinel_headers: exported_name(source, &header_local).unwrap_or_default(),
        resolve_integrity: None,
        resolve_integrity_module: None,
    };
    if contract.finalize_requirements.is_empty()
        || contract.proof_manager.is_empty()
        || contract.turnstile_manager.is_empty()
        || contract.request_client.is_empty()
        || contract.build_sentinel_headers.is_empty()
    {
        return Err("ChatGPT Web first-party module contract exports were not found".into());
    }
    Ok(contract)
}

#[derive(Default)]
struct PartialContract {
    finalize_requirements: Option<String>,
    proof_manager: Option<String>,
    turnstile_manager: Option<String>,
    request_client: Option<String>,
    build_sentinel_headers: Option<String>,
    resolve_integrity: Option<String>,
    resolve_integrity_module: Option<String>,
}

fn parse_finalize_loose(source: &str) -> Option<String> {
    if let Some(found) = parse_finalize_function(source) {
        return Some(found);
    }
    let position = source.find("finalizeChatRequirements")?;
    let rest = &source[position + "finalizeChatRequirements".len()..];
    let rest = rest.trim_start();
    let rest = rest.strip_prefix(':')?.trim_start();
    let rest = rest.strip_prefix('(')?.trim_start();
    let rest = rest.strip_prefix(')')?.trim_start();
    let rest = rest.strip_prefix("=>")?.trim_start();
    parse_ident(rest, 0).map(str::to_string)
}

fn parse_integrity(source: &str) -> Option<(String, String, String)> {
    const NEEDLE: &str = ":(function(e,t,n){n.d(t,{";
    let mut search = 0;
    while let Some(position) = find_from(source, NEEDLE, search) {
        search = position + 1;
        let prefix_ok = position == 0 || source[..position].ends_with("}),");
        if !prefix_ok {
            continue;
        }
        let Some(module_id) = ident_before(source, position) else { continue };
        if !module_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'$')
        {
            continue;
        }
        let exports_start = position + NEEDLE.len();
        let Some(exports_end) = find_from(source, "}", exports_start) else { continue };
        let export_map = &source[exports_start..exports_end];
        const CLOSE: &str = "});";
        let Some(rest) = source[exports_end..].strip_prefix(CLOSE) else { continue };
        let window = &rest[..rest.len().min(1800)];
        let Some(async_at) = window.find("async function ") else { continue };
        let local_at = exports_end + CLOSE.len() + async_at + "async function ".len();
        let Some(resolve_local) = parse_ident(source, local_at) else { continue };
        let signature = &source[local_at + resolve_local.len()..];
        let Some(signature) = signature.strip_prefix("(e){let t=") else { continue };
        let Some(first) = parse_ident(signature, 0) else { continue };
        let Some(signature) = signature[first.len()..].strip_prefix("(),n=") else { continue };
        let Some(second) = parse_ident(signature, 0) else { continue };
        if !signature[second.len()..].starts_with("(await e(t))") {
            continue;
        }
        let Some(export_name) = find_export_getter(export_map, resolve_local) else { continue };
        return Some((module_id.to_string(), export_name, resolve_local.to_string()));
    }
    None
}

fn find_export_getter(export_map: &str, local: &str) -> Option<String> {
    let needle = format!("()=>{local}");
    let mut search = 0;
    while let Some(position) = find_from(export_map, &needle, search) {
        search = position + 1;
        let before = export_map.get(..position)?;
        let before_trimmed = before.trim_end();
        let before_trimmed = before_trimmed.strip_suffix(':')?;
        let name = ident_before(before_trimmed, before_trimmed.len())?;
        let name_start = before_trimmed.len() - name.len();
        let boundary_ok = name_start == 0
            || before_trimmed.as_bytes().get(name_start - 1) == Some(&b',')
            || before_trimmed[..name_start].trim_end().as_bytes().last() == Some(&b',');
        let after = export_map.get(position + needle.len()..)?;
        let tail_ok = after.is_empty() || after.starts_with(',') || after.starts_with('}');
        if boundary_ok && tail_ok {
            return Some(name.to_string());
        }
    }
    None
}

fn parse_partial(source: &str) -> PartialContract {
    let mut result = PartialContract::default();
    if let Some(local) = parse_finalize_loose(source) {
        result.finalize_requirements = Some(exported_name(source, &local).unwrap_or(local));
    }
    let enforcement = parse_enforcement(source);
    let proof_local = enforcement
        .as_ref()
        .map(|(proof, _)| proof.clone())
        .or_else(|| {
            let position = source.find(".getEnforcementToken(")?;
            let mut search = position;
            loop {
                let fragment = source.get(search..(search + 200).min(source.len()))?;
                if fragment.contains("forceSync:!0") {
                    return ident_before(source, search).map(str::to_string);
                }
                search = find_from(source, ".getEnforcementToken(", search + 1)?;
            }
        });
    let turnstile_local = enforcement.as_ref().map(|(_, turnstile)| turnstile.clone());
    if let Some(local) = proof_local {
        result.proof_manager = Some(exported_name(source, &local).unwrap_or(local));
    }
    if let Some(local) = turnstile_local {
        result.turnstile_manager = Some(exported_name(source, &local).unwrap_or(local));
    }
    if let Some(local) = parse_request_client_loose(source) {
        result.request_client = Some(exported_name(source, &local).unwrap_or(local));
    }
    if let Some(local) = parse_header_builder_loose(source) {
        result.build_sentinel_headers = Some(exported_name(source, &local).unwrap_or(local));
    }
    if let Some((module_id, export_name, _local)) = parse_integrity(source) {
        result.resolve_integrity = Some(export_name);
        result.resolve_integrity_module = Some(module_id);
    }
    result
}

// ─── Asset discovery ────────────────────────────────────────────────────────

fn is_chatgpt_asset_url(url: &Url) -> bool {
    if url.origin().ascii_serialization() != CHATGPT_ORIGIN {
        return false;
    }
    let path = url.path();
    let Some(rest) = path.strip_prefix('/') else { return false };
    let mut segments = rest.split('/');
    let Some(first) = segments.next() else { return false };
    let Some(second) = segments.next() else { return false };
    let Some(file) = segments.next() else { return false };
    if segments.next().is_some() {
        return false;
    }
    matches!(first, "cdn" | "unauth-mweb" | "auth-mweb")
        && matches!(second, "assets" | "scripts")
        && file.len() > 3
        && file.ends_with(".js")
        && file[..file.len() - 3]
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'.' || byte == b'_' || byte == b'-')
}

pub(super) fn require_chatgpt_asset_url(value: &str) -> Result<String, String> {
    let invalid = || "ChatGPT Web exposed an invalid first-party asset URL".to_string();
    let url = Url::parse(value).map_err(|_| invalid())?;
    if !is_chatgpt_asset_url(&url) {
        return Err(invalid());
    }
    Ok(url.to_string())
}

fn collect_asset_candidates(resource_urls: &[String], module_preload_urls: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for url in resource_urls.iter().chain(module_preload_urls.iter()) {
        let Ok(parsed) = Url::parse(url) else { continue };
        if !is_chatgpt_asset_url(&parsed) {
            continue;
        }
        let normalized = parsed.to_string();
        if seen.insert(normalized.clone()) {
            out.push(normalized);
        }
    }
    out
}

fn extract_asset_references(source: &str, parent_asset_url: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut references = Vec::new();
    let Some(parent) = Url::parse(parent_asset_url).ok() else {
        return references;
    };
    for quote in ['"', '\''] {
        let needle = format!("{quote}./");
        let mut search = 0;
        while let Some(position) = find_from(source, &needle, search) {
            search = position + 1;
            let start = position + needle.len();
            let rest = &source[start..];
            let end = rest
                .bytes()
                .position(|byte| !(byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-'))
                .unwrap_or(rest.len());
            let name = &rest[..end];
            if !name.ends_with(".js") || name.len() <= 3 {
                continue;
            }
            if !name[..name.len() - 3]
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
            {
                continue;
            }
            let after = rest.as_bytes().get(end).copied();
            if after != Some(quote as u8) {
                continue;
            }
            let Ok(resolved) = parent.join(&format!("./{name}")) else { continue };
            let normalized = resolved.to_string();
            if !is_chatgpt_asset_url(&resolved) {
                continue;
            }
            if seen.insert(normalized.clone()) {
                references.push(normalized);
            }
        }
    }
    references
}

async fn read_asset_source(url: &str, policy: &NetworkPolicy<'_>) -> Result<String, String> {
    let parsed = Url::parse(url).map_err(|_| "ChatGPT Web first-party asset could not be loaded".to_string())?;
    let http = fetch_client(&parsed, policy)
        .await
        .map_err(|_| "ChatGPT Web first-party asset could not be loaded".to_string())?;
    let response = tokio::time::timeout(ASSET_FETCH_TIMEOUT, http.get(parsed).send())
        .await
        .map_err(|_| "ChatGPT Web first-party asset could not be loaded".to_string())?
        .map_err(|_| "ChatGPT Web first-party asset could not be loaded".to_string())?;
    if !response.status().is_success() {
        return Err("ChatGPT Web first-party asset could not be loaded".into());
    }
    let declared = response
        .headers()
        .get(reqwest::header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.trim().parse::<u64>().ok());
    if declared.is_some_and(|size| size > MAX_ASSET_SOURCE_BYTES as u64) {
        return Err("ChatGPT Web first-party asset exceeded the size limit".into());
    }
    let mut response = response;
    let mut bytes = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                if bytes.len().saturating_add(chunk.len()) > MAX_ASSET_SOURCE_BYTES {
                    return Err("ChatGPT Web first-party asset exceeded the size limit".into());
                }
                bytes.extend_from_slice(&chunk);
            }
            Ok(None) => break,
            Err(_) => return Err("ChatGPT Web first-party asset could not be loaded".into()),
        }
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

fn contract_cache() -> &'static Mutex<HashMap<String, Contract>> {
    static CACHE: OnceLock<Mutex<HashMap<String, Contract>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn last_known_asset() -> &'static Mutex<Option<String>> {
    static LAST: OnceLock<Mutex<Option<String>>> = OnceLock::new();
    LAST.get_or_init(|| Mutex::new(None))
}

struct DiscoveryState {
    queue: VecDeque<String>,
    visited: HashSet<String>,
    last_error: Option<String>,
    partial: PartialContract,
    symbol_asset_urls: HashMap<String, String>,
}

impl DiscoveryState {
    fn record_partial(&mut self, partial: PartialContract, asset_url: &str) {
        let mut record = |key: &str, slot: &mut Option<String>, value: Option<String>| {
            if slot.is_none()
                && let Some(value) = value
            {
                *slot = Some(value);
                self.symbol_asset_urls.insert(key.to_string(), asset_url.to_string());
            }
        };
        record("finalizeRequirements", &mut self.partial.finalize_requirements, partial.finalize_requirements);
        record("proofManager", &mut self.partial.proof_manager, partial.proof_manager);
        record("turnstileManager", &mut self.partial.turnstile_manager, partial.turnstile_manager);
        record("requestClient", &mut self.partial.request_client, partial.request_client);
        record("buildSentinelHeaders", &mut self.partial.build_sentinel_headers, partial.build_sentinel_headers);
        record("resolveIntegrity", &mut self.partial.resolve_integrity, partial.resolve_integrity);
        record("resolveIntegrityModule", &mut self.partial.resolve_integrity_module, partial.resolve_integrity_module);
    }

    fn complete_contract(&self) -> Option<Contract> {
        let request_client = self.partial.request_client.clone()?;
        let integrity_ready = self.partial.resolve_integrity.is_some()
            && self.partial.resolve_integrity_module.is_some();
        let legacy_ready = self.partial.finalize_requirements.is_some()
            && self.partial.proof_manager.is_some()
            && self.partial.build_sentinel_headers.is_some();
        if !integrity_ready && !legacy_ready {
            return None;
        }
        let proof = self.partial.proof_manager.clone().unwrap_or_default();
        Some(Contract {
            finalize_requirements: self.partial.finalize_requirements.clone().unwrap_or_default(),
            proof_manager: proof.clone(),
            turnstile_manager: self
                .partial
                .turnstile_manager
                .clone()
                .unwrap_or_else(|| proof.clone()),
            request_client,
            build_sentinel_headers: self.partial.build_sentinel_headers.clone().unwrap_or_default(),
            resolve_integrity: self.partial.resolve_integrity.clone(),
            resolve_integrity_module: self.partial.resolve_integrity_module.clone(),
        })
    }
}

async fn inspect_asset(
    candidate: &str,
    state: &mut DiscoveryState,
    policy: &NetworkPolicy<'_>,
) -> Option<(String, Contract)> {
    let Ok(asset_url) = require_chatgpt_asset_url(candidate) else {
        state.last_error = Some("Invalid ChatGPT asset URL".into());
        return None;
    };
    if !state.visited.insert(asset_url.clone()) {
        return None;
    }
    if let Some(cached) = contract_cache().lock().ok().and_then(|cache| cache.get(&asset_url).cloned()) {
        return Some((asset_url, cached));
    }
    let source = match read_asset_source(&asset_url, policy).await {
        Ok(source) => source,
        Err(message) => {
            state.last_error = Some(message);
            return None;
        }
    };
    match parse_contract(&source) {
        Ok(contract) => {
            if let Ok(mut cache) = contract_cache().lock() {
                cache.insert(asset_url.clone(), contract.clone());
            }
            if let Ok(mut last) = last_known_asset().lock() {
                *last = Some(asset_url.clone());
            }
            Some((asset_url, contract))
        }
        Err(_) => {
            let partial = parse_partial(&source);
            state.record_partial(partial, &asset_url);
            if let Some(contract) = state.complete_contract() {
                let primary = state
                    .symbol_asset_urls
                    .get("finalizeRequirements")
                    .cloned()
                    .unwrap_or_else(|| asset_url.clone());
                if let Ok(mut last) = last_known_asset().lock() {
                    *last = Some(primary.clone());
                }
                return Some((primary, contract));
            }
            let mut found = Vec::new();
            let mut push = |key: &str, set: bool| {
                if set {
                    found.push(key.to_string());
                }
            };
            push("finalizeRequirements", state.partial.finalize_requirements.is_some());
            push("proofManager", state.partial.proof_manager.is_some());
            push("turnstileManager", state.partial.turnstile_manager.is_some());
            push("requestClient", state.partial.request_client.is_some());
            push("buildSentinelHeaders", state.partial.build_sentinel_headers.is_some());
            push("resolveIntegrity", state.partial.resolve_integrity.is_some());
            push("resolveIntegrityModule", state.partial.resolve_integrity_module.is_some());
            state.last_error = Some(if found.is_empty() {
                "ChatGPT module discovery failed".into()
            } else {
                format!("ChatGPT module discovery incomplete: found {}", found.join(", "))
            });
            for reference in extract_asset_references(&source, &asset_url) {
                if !state.visited.contains(&reference) {
                    state.queue.push_back(reference);
                }
            }
            None
        }
    }
}

async fn collect_page_asset_candidates(page: &Page) -> Result<Vec<String>, String> {
    let script = "(() => ({ modulePreloadUrls: Array.from(document.querySelectorAll('link[rel=\"modulepreload\"][href]'), (link) => link.href), resourceUrls: performance.getEntriesByType('resource').map((entry) => entry.name) }))()";
    let value = page
        .evaluate(script, EVAL_TIMEOUT)
        .await
        .map_err(evaluate_message)?;
    let strings = |key: &str| -> Vec<String> {
        value
            .get(key)
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default()
    };
    Ok(collect_asset_candidates(&strings("resourceUrls"), &strings("modulePreloadUrls")))
}

async fn discover_first_party_module(
    page: &Page,
    policy: &NetworkPolicy<'_>,
) -> Result<(String, Contract), String> {
    let mut state = DiscoveryState {
        queue: VecDeque::new(),
        visited: HashSet::new(),
        last_error: None,
        partial: PartialContract::default(),
        symbol_asset_urls: HashMap::new(),
    };
    if let Some(last) = last_known_asset().lock().ok().and_then(|last| last.clone()) {
        state.queue.push_back(last);
    }
    let deadline = Instant::now() + MODULE_DISCOVERY_TIMEOUT;
    while Instant::now() <= deadline && state.visited.len() < MAX_DISCOVERY_ASSETS {
        if let Ok(candidates) = collect_page_asset_candidates(page).await {
            state.queue.extend(candidates);
        }
        while let Some(candidate) = state.queue.pop_front() {
            if state.visited.len() >= MAX_DISCOVERY_ASSETS {
                break;
            }
            if let Some(found) = inspect_asset(&candidate, &mut state, policy).await {
                return Ok(found);
            }
        }
        if Instant::now() < deadline {
            tokio::time::sleep(MODULE_DISCOVERY_POLL).await;
        }
    }
    let _ = state.last_error;
    Err("ChatGPT Web first-party request module was not loaded".into())
}

fn build_bridge_module_source(asset_url: &str, contract: &Contract) -> Result<String, String> {
    let url_literal = json_literal(&require_chatgpt_asset_url(asset_url)?);
    let names = contract_names_literal(contract);
    let key_literal = json_literal(FIRST_PARTY_BRIDGE_KEY);
    if let (Some(resolve), Some(module)) = (&contract.resolve_integrity, &contract.resolve_integrity_module) {
        let resolve_literal = json_literal(resolve);
        let module_literal = json_literal(module);
        let mut out = String::new();
        out.push_str(&format!("import * as upstream from {url_literal};"));
        out.push_str(&format!("const names = {names};"));
        out.push_str("const modules = upstream.__webpack_modules__;");
        out.push_str(&format!("const factory = modules?.[{module_literal}];"));
        out.push_str("if (typeof factory !== \"function\") throw new Error(\"ChatGPT integrity module factory is unavailable\");");
        out.push_str("const exports = {};");
        out.push_str("const requireShim = id => {");
        out.push_str("if (id === \"TI\" || id === \"DD\") return { a: () => crypto.randomUUID() };");
        out.push_str("const real = modules[id];");
        out.push_str("if (typeof real === \"function\") {");
        out.push_str("const nested = {};");
        out.push_str("real({}, nested, requireShim);");
        out.push_str("return nested;");
        out.push_str("}");
        out.push_str("throw new Error(\"Unsupported ChatGPT integrity dependency: \" + id);");
        out.push_str("};");
        out.push_str("requireShim.d = (target, definitions) => {");
        out.push_str("for (const [name, getter] of Object.entries(definitions)) {");
        out.push_str("Object.defineProperty(target, name, { enumerable: true, get: getter });");
        out.push_str("}");
        out.push_str("};");
        out.push_str("factory({}, exports, requireShim);");
        out.push_str(&format!("const resolveIntegrity = exports[{resolve_literal}];"));
        out.push_str("if (typeof resolveIntegrity !== \"function\") throw new Error(\"ChatGPT integrity resolver is unavailable\");");
        out.push_str("const sessionPromise = fetch(\"/api/auth/session\", { credentials: \"include\" }).then(async response => {");
        out.push_str("if (!response.ok) throw new Error(\"ChatGPT browser session is unavailable\");");
        out.push_str("return response.json();");
        out.push_str("});");
        out.push_str("const requestClient = {");
        out.push_str("safePost: async (path, options = {}) => {");
        out.push_str("const headers = new Headers(options.additionalHeaders || {});");
        out.push_str("const session = await sessionPromise;");
        out.push_str("if (typeof session?.accessToken === \"string\" && session.accessToken) {");
        out.push_str("headers.set(\"Authorization\", \"Bearer \" + session.accessToken);");
        out.push_str("}");
        out.push_str("headers.set(\"Accept\", \"application/json\");");
        out.push_str("if (!headers.has(\"Content-Type\")) headers.set(\"Content-Type\", \"application/json\");");
        out.push_str("const body = typeof options.requestBody === \"string\" ? options.requestBody : JSON.stringify(options.requestBody ?? {});");
        out.push_str("const response = await fetch(\"/backend-api\" + path, {");
        out.push_str("method: \"POST\", credentials: \"include\", headers, body, signal: options.signal");
        out.push_str("});");
        out.push_str("if (options.skipJsonTransform) return response;");
        out.push_str("if (!response.ok) throw new Error(\"ChatGPT request failed with status \" + response.status);");
        out.push_str("return response.json();");
        out.push_str("}");
        out.push_str("};");
        out.push_str(&format!("window[{key_literal}] = {{ requestClient, resolveIntegrity }};"));
        return Ok(out);
    }
    Ok(format!(
        "import * as upstream from {url_literal};\
         const names = {names};\
         window[{key_literal}] = {{\
         finalizeRequirements: upstream[names.finalizeRequirements],\
         proofManager: upstream[names.proofManager],\
         turnstileManager: upstream[names.turnstileManager],\
         requestClient: upstream[names.requestClient],\
         buildSentinelHeaders: upstream[names.buildSentinelHeaders],\
         resolveIntegrity: names.resolveIntegrity ? upstream[names.resolveIntegrity] : undefined\
         }};"
    ))
}

fn contract_names_literal(contract: &Contract) -> String {
    let mut map = Map::new();
    map.insert("finalizeRequirements".into(), json!(contract.finalize_requirements));
    map.insert("proofManager".into(), json!(contract.proof_manager));
    map.insert("turnstileManager".into(), json!(contract.turnstile_manager));
    map.insert("requestClient".into(), json!(contract.request_client));
    map.insert("buildSentinelHeaders".into(), json!(contract.build_sentinel_headers));
    if let Some(resolve) = &contract.resolve_integrity {
        map.insert("resolveIntegrity".into(), json!(resolve));
    }
    if let Some(module) = &contract.resolve_integrity_module {
        map.insert("resolveIntegrityModule".into(), json!(module));
    }
    Value::Object(map).to_string()
}

fn evaluate_message(error: crate::open_sse::browser::BrowserError) -> String {
    error
        .message
        .lines()
        .next()
        .unwrap_or("browser script failed")
        .trim()
        .to_string()
}

fn json_literal(text: &str) -> String {
    serde_json::to_string(text).unwrap_or_else(|_| "\"\"".into())
}

fn describe_bridge_load_failure(signals: &[(String, String)]) -> String {
    const BASE: &str = "ChatGPT Web first-party bridge module failed to load";
    if signals.is_empty() {
        return format!("{BASE} (no CSP violation, failed request or page error was captured)");
    }
    let ranked = signals
        .iter()
        .find(|(kind, _)| kind == "csp")
        .or_else(|| signals.iter().find(|(kind, _)| kind == "requestfailed"))
        .unwrap_or(&signals[0]);
    format!("{BASE}: {}: {}", ranked.0, ranked.1)
}

fn bridge_ready_script() -> String {
    format!(
        "(() => {{ const root = globalThis; const key = {}; return typeof root[key] === \"object\" && root[key] !== null; }})()",
        json_literal(FIRST_PARTY_BRIDGE_KEY)
    )
}

pub(super) async fn ensure_first_party_bridge(
    page: &Page,
    policy: &NetworkPolicy<'_>,
) -> Result<(), String> {
    let ready = page
        .evaluate(&bridge_ready_script(), EVAL_TIMEOUT)
        .await
        .map_err(evaluate_message)?;
    if ready == Value::Bool(true) {
        return Ok(());
    }
    let (asset_url, contract) = discover_first_party_module(page, policy).await?;
    let module_source = build_bridge_module_source(&asset_url, &contract)?;
    let script = format!(
        r#"(() => {{
  try {{
    const root = globalThis;
    const bridgeKey = {bridge_key};
    if (typeof root[bridgeKey] === "object" && root[bridgeKey] !== null) return {{ ok: true, value: null }};
    const source = {source};
    const errors = [];
    const onError = (event) => {{ errors.push(String(event.message || event.error || "page error")); }};
    window.addEventListener("error", onError);
    let cspDetail = "";
    const violationListener = new AbortController();
    document.addEventListener("securitypolicyviolation", (event) => {{
      if (!cspDetail) cspDetail = `${{event.violatedDirective}} blocked ${{event.blockedURI}}`;
    }}, {{ signal: violationListener.signal }});
    const blobUrl = URL.createObjectURL(new Blob([source], {{ type: "text/javascript" }}));
    const script = document.createElement("script");
    script.type = "module";
    script.src = blobUrl;
    const outcome = new Promise((resolve) => {{
      script.onload = () => {{
        URL.revokeObjectURL(blobUrl);
        violationListener.abort();
        if (typeof root[bridgeKey] === "object" && root[bridgeKey] !== null) resolve({{ reason: "" }});
        else resolve({{ reason: "ChatGPT Web first-party bridge did not initialize" }});
      }};
      script.onerror = () => {{
        URL.revokeObjectURL(blobUrl);
        violationListener.abort();
        resolve({{ reason: cspDetail ? `csp: ${{cspDetail}}` : "no in-page reason" }});
      }};
      document.head.appendChild(script);
    }});
    return outcome.then((result) => {{
      window.removeEventListener("error", onError);
      return {{ ok: !result.reason, error: result.reason, pageErrors: errors }};
    }});
  }} catch (error) {{
    return {{ ok: false, error: String(error?.message || error), pageErrors: [] }};
  }}
}})()"#,
        bridge_key = json_literal(FIRST_PARTY_BRIDGE_KEY),
        source = json_literal(&module_source),
    );
    let value = page
        .evaluate(&script, BRIDGE_EVAL_TIMEOUT)
        .await
        .map_err(evaluate_message)?;
    if value.get("ok") == Some(&Value::Bool(true)) {
        return Ok(());
    }
    let in_page = value.get("error").and_then(Value::as_str).unwrap_or("no in-page reason");
    let mut signals: Vec<(String, String)> = Vec::new();
    if let Some(detail) = in_page.strip_prefix("csp: ") {
        signals.push(("csp".into(), detail.to_string()));
    } else if !in_page.is_empty() && in_page != "no in-page reason" {
        signals.push(("pageerror".into(), in_page.to_string()));
    }
    if let Some(errors) = value.get("pageErrors").and_then(Value::as_array) {
        for error in errors.iter().filter_map(Value::as_str) {
            signals.push(("pageerror".into(), error.to_string()));
        }
    }
    Err(describe_bridge_load_failure(&signals))
}

// ─── In-page request scope ─────────────────────────────────────────────────

async fn register_attachments(
    page: &Page,
    request_id: &str,
    attachments: &[FirstPartyAttachment],
) -> Result<Vec<(String, String)>, String> {
    let metadata: Vec<Value> = attachments
        .iter()
        .map(|attachment| {
            json!({
                "kind": if attachment.is_image { "image" } else { "file" },
                "mimeType": attachment.mime_type,
                "name": attachment.name,
                "size": attachment.data.len(),
            })
        })
        .collect();
    let script = format!(
        r#"(async () => {{
  const root = globalThis;
  const bridge = root[{bridge_key}];
  if (typeof bridge?.requestClient?.safePost !== "function") {{
    throw new Error("ChatGPT Web first-party request client is unavailable");
  }}
  const abortStore = (root[{abort_key}] ??= {{}});
  const controller = new AbortController();
  abortStore[{request_id}] = controller;
  const registered = [];
  for (const attachment of {metadata}) {{
    const useCase = attachment.kind === "image" ? "multimodal" : "my_files";
    const response = await bridge.requestClient.safePost("/files", {{
      requestBody: {{
        file_name: attachment.name,
        file_size: attachment.size,
        use_case: useCase,
        timezone_offset_min: new Date().getTimezoneOffset(),
        reset_rate_limits: false,
        supports_direct_azure_multipart: true,
        mime_type: attachment.mimeType,
        entry_surface: "chat_composer",
        selection_method: "file_picker",
        client_resolved_mime_type: attachment.mimeType,
        mime_resolution_source: "filename_extension",
        store_in_library: false,
      }},
      signal: controller.signal,
    }});
    let payload = response;
    if (response instanceof Response) {{
      if (!response.ok) {{
        const status = response.status;
        await response.body?.cancel().catch(() => {{}});
        throw new Error(`ChatGPT Web file registration failed with status ${{status}}`);
      }}
      payload = await response.json();
    }}
    if (!payload || typeof payload !== "object" || typeof payload.file_id !== "string" || typeof payload.upload_url !== "string") {{
      throw new Error("ChatGPT Web file registration returned an invalid response");
    }}
    registered.push({{ fileId: payload.file_id, uploadUrl: payload.upload_url }});
  }}
  return registered;
}})()"#,
        bridge_key = json_literal(FIRST_PARTY_BRIDGE_KEY),
        abort_key = json_literal(FIRST_PARTY_ABORT_KEY),
        request_id = json_literal(request_id),
        metadata = Value::Array(metadata),
    );
    let value = page
        .evaluate(&script, REQUEST_EVAL_TIMEOUT)
        .await
        .map_err(evaluate_message)?;
    let items = value
        .as_array()
        .ok_or_else(|| "ChatGPT Web file registration returned an invalid response".to_string())?;
    let mut registered = Vec::new();
    for item in items {
        let file_id = item["fileId"]
            .as_str()
            .ok_or_else(|| "ChatGPT Web file registration returned an invalid response".to_string())?;
        let upload_url = item["uploadUrl"]
            .as_str()
            .ok_or_else(|| "ChatGPT Web file registration returned an invalid response".to_string())?;
        registered.push((file_id.to_string(), upload_url.to_string()));
    }
    Ok(registered)
}

fn require_upload_url(value: &str) -> Result<String, String> {
    let invalid = || "ChatGPT Web returned an invalid upload destination".to_string();
    let url = Url::parse(value).map_err(|_| invalid())?;
    if url.scheme() != "https" {
        return Err(invalid());
    }
    let Some(host) = url.host_str().map(str::to_ascii_lowercase) else {
        return Err(invalid());
    };
    let allowed = host == "oaiusercontent.com" || host.ends_with(".oaiusercontent.com");
    if !allowed {
        return Err(invalid());
    }
    Ok(url.to_string())
}

async fn upload_registered_attachments(
    registered: &[(String, String)],
    attachments: &[FirstPartyAttachment],
    policy: &NetworkPolicy<'_>,
    cancel: Option<&tokio_util::sync::CancellationToken>,
) -> Result<(), String> {
    for (index, (_, upload_url)) in registered.iter().enumerate() {
        let attachment = attachments
            .get(index)
            .ok_or_else(|| "ChatGPT Web file registration returned an invalid response".to_string())?;
        let destination = require_upload_url(upload_url)?;
        let parsed = Url::parse(&destination).map_err(|_| "ChatGPT Web returned an invalid upload destination".to_string())?;
        let http = fetch_client(&parsed, policy)
            .await
            .map_err(|_| "ChatGPT Web attachment upload failed".to_string())?;
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert(ACCEPT, reqwest::header::HeaderValue::from_static("application/json, text/plain, */*"));
        headers.insert(
            CONTENT_TYPE,
            sensitive(&attachment.mime_type)?,
        );
        headers.insert(
            "x-ms-blob-type",
            reqwest::header::HeaderValue::from_static("BlockBlob"),
        );
        headers.insert(
            "x-ms-version",
            reqwest::header::HeaderValue::from_static("2020-04-08"),
        );
        let pending = http
            .request(Method::PUT, parsed)
            .headers(headers)
            .body(attachment.data.clone())
            .send();
        let response = match cancel {
            Some(cancel) => tokio::select! {
                _ = cancel.cancelled() => return Err("Request aborted".into()),
                result = pending => result,
            },
            None => pending.await,
        }
        .map_err(|_| "ChatGPT Web attachment upload failed".to_string())?;
        if !response.status().is_success() {
            return Err(format!(
                "ChatGPT Web attachment upload failed with status {}",
                response.status().as_u16()
            ));
        }
    }
    Ok(())
}

fn browser_registered(
    registered: &[(String, String)],
    attachments: &[FirstPartyAttachment],
) -> Vec<Value> {
    registered
        .iter()
        .enumerate()
        .filter_map(|(index, (file_id, _))| {
            let attachment = attachments.get(index)?;
            let mut entry = json!({
                "fileId": file_id,
                "kind": if attachment.is_image { "image" } else { "file" },
                "mimeType": attachment.mime_type,
                "name": attachment.name,
                "size": attachment.data.len(),
            });
            if let Some(width) = attachment.width {
                entry["width"] = json!(width);
            }
            if let Some(height) = attachment.height {
                entry["height"] = json!(height);
            }
            Some(entry)
        })
        .collect()
}

async fn process_registered_attachments(
    page: &Page,
    request_id: &str,
    registered: &[Value],
) -> Result<(), String> {
    let script = format!(
        r#"(async () => {{
  const root = globalThis;
  const bridge = root[{bridge_key}];
  if (typeof bridge?.requestClient?.safePost !== "function") {{
    throw new Error("ChatGPT Web first-party request client is unavailable");
  }}
  const abortStore = root[{abort_key}];
  const controller = abortStore?.[{request_id}];
  if (!controller) throw new Error("ChatGPT Web request cancellation scope is unavailable");
  for (const item of {registered}) {{
    const useCase = item.kind === "image" ? "multimodal" : "my_files";
    const processResponse = await bridge.requestClient.safePost("/files/process_upload_stream", {{
      requestBody: {{
        file_id: item.fileId,
        use_case: useCase,
        index_for_retrieval: item.kind !== "image",
        file_name: item.name,
        entry_surface: "chat_composer",
        metadata: {{
          store_in_library: false,
          is_temporary_chat: true,
          library_eligibility_reason: "eligible",
          is_project_thread: false,
        }},
      }},
      signal: controller.signal,
      skipJsonTransform: true,
    }});
    if (processResponse instanceof Response) {{
      const status = processResponse.status;
      const ok = processResponse.ok;
      await processResponse.text();
      if (!ok) throw new Error(`ChatGPT Web file processing failed with status ${{status}}`);
    }}
  }}
  return true;
}})()"#,
        bridge_key = json_literal(FIRST_PARTY_BRIDGE_KEY),
        abort_key = json_literal(FIRST_PARTY_ABORT_KEY),
        request_id = json_literal(request_id),
        registered = Value::Array(registered.to_vec()),
    );
    page.evaluate(&script, REQUEST_EVAL_TIMEOUT)
        .await
        .map(|_| ())
        .map_err(evaluate_message)
}

async fn store_conversation_draft(
    page: &Page,
    prompt: &str,
    request_id: &str,
    registered: &[Value],
    selection: &FirstPartyModel,
    plugin_hints: &[String],
) -> Result<(), String> {
    let (model, reason) = direct_model(*selection);
    let mode = json!({"model": model, "reason": reason});
    let script = format!(
        r#"(() => {{
  const root = globalThis;
  const mode = {mode};
  const registered = {registered};
  const pluginHints = {plugin_hints};
  const images = registered.filter((item) => item.kind === "image");
  const attachments = registered.map((item) => ({{
    id: item.fileId,
    size: item.size,
    name: item.name,
    mime_type: item.mimeType,
    ...(item.kind === "image" ? {{ width: item.width, height: item.height }} : {{ non_library_my_files_injest_upload: true }}),
    source: "local",
    is_big_paste: false,
  }}));
  const systemHints = [...(mode.reason ? ["reason"] : []), ...(Array.isArray(pluginHints) ? pluginHints : [])];
  const metadata = {{
    ...(systemHints.length ? {{ system_hints: systemHints }} : {{}}),
    ...(attachments.length ? {{ attachments }} : {{}}),
    serialization_metadata: {{ custom_symbol_offsets: [] }},
  }};
  const content = images.length
    ? {{
        content_type: "multimodal_text",
        parts: [
          ...images.map((item) => ({{
            content_type: "image_asset_pointer",
            asset_pointer: `sediment://${{item.fileId}}`,
            size_bytes: item.size,
            width: item.width,
            height: item.height,
          }})),
          {prompt},
        ],
      }}
    : {{ content_type: "text", parts: [{prompt}] }};
  const requestStore = (root[{request_key}] ??= {{}});
  requestStore[{request_id}] = {{
    body: {{
      action: "next",
      messages: [{{
        id: crypto.randomUUID(),
        author: {{ role: "user" }},
        create_time: Date.now() / 1000,
        content,
        metadata,
      }}],
      parent_message_id: "client-created-root",
      model: mode.model,
      timezone_offset_min: new Date().getTimezoneOffset(),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      history_and_training_disabled: true,
      conversation_mode: {{ kind: "primary_assistant" }},
      system_hints: systemHints,
      supports_buffering: true,
      supported_encodings: ["v1"],
    }},
  }};
  return true;
}})()"#,
        mode = mode,
        registered = Value::Array(registered.to_vec()),
        plugin_hints = Value::Array(plugin_hints.iter().map(|hint| json!(hint)).collect()),
        prompt = json_literal(prompt),
        request_key = json_literal(FIRST_PARTY_REQUEST_KEY),
        request_id = json_literal(request_id),
    );
    page.evaluate(&script, EVAL_TIMEOUT)
        .await
        .map(|_| ())
        .map_err(evaluate_message)
}

async fn store_conversation_headers(page: &Page, request_id: &str) -> Result<(), String> {
    let script = format!(
        r#"(async () => {{
  const root = globalThis;
  const bridge = root[{bridge_key}];
  const legacyBridgeReady = [
    bridge?.finalizeRequirements,
    bridge?.proofManager?.getEnforcementToken,
    bridge?.turnstileManager?.getEnforcementToken,
    bridge?.buildSentinelHeaders,
  ].every((member) => typeof member === "function");
  const resolverReady = typeof bridge?.resolveIntegrity === "function" && typeof bridge?.requestClient?.safePost === "function";
  if (!legacyBridgeReady && !resolverReady) {{
    throw new Error("ChatGPT Web first-party challenge bridge is incomplete");
  }}
  const controller = (root[{abort_key}])?.[{request_id}];
  const draft = (root[{request_key}])?.[{request_id}];
  if (!controller || !draft) throw new Error("ChatGPT Web request scope is unavailable");
  if (resolverReady) {{
    const integrity = await bridge.resolveIntegrity(async (proof) =>
      bridge.requestClient.safePost("/sentinel/chat-requirements/prepare", {{
        requestBody: {{ p: proof }},
        signal: controller.signal,
      }})
    );
    draft.additionalHeaders = integrity?.headers ?? {{}};
  }} else {{
    const requirements = await bridge.finalizeRequirements(false, "none");
    if (controller.signal.aborted) throw new DOMException("Aborted", "AbortError");
    const [proof, turnstile] = await Promise.all([
      bridge.proofManager.getEnforcementToken(requirements, {{ forceSync: true }}),
      bridge.turnstileManager.getEnforcementToken(requirements),
    ]);
    draft.additionalHeaders = bridge.buildSentinelHeaders(requirements, turnstile, proof, null, null, null);
  }}
  return true;
}})()"#,
        bridge_key = json_literal(FIRST_PARTY_BRIDGE_KEY),
        abort_key = json_literal(FIRST_PARTY_ABORT_KEY),
        request_key = json_literal(FIRST_PARTY_REQUEST_KEY),
        request_id = json_literal(request_id),
    );
    page.evaluate(&script, REQUEST_EVAL_TIMEOUT)
        .await
        .map(|_| ())
        .map_err(evaluate_message)
}

async fn submit_conversation_request(page: &Page, request_id: &str) -> Result<(), String> {
    let script = format!(
        r#"(async () => {{
  const root = globalThis;
  const requestClient = (root[{bridge_key}])?.requestClient;
  const controller = (root[{abort_key}])?.[{request_id}];
  const draft = (root[{request_key}])?.[{request_id}];
  if (typeof requestClient?.safePost !== "function" || !controller || !draft) {{
    throw new Error("ChatGPT Web conversation request scope is unavailable");
  }}
  const response = await requestClient.safePost("/f/conversation", {{
    requestBody: draft.body,
    additionalHeaders: draft.additionalHeaders,
    signal: controller.signal,
    skipJsonTransform: true,
  }});
  if (!(response instanceof Response)) {{
    throw new Error("ChatGPT Web conversation returned an invalid response");
  }}
  if (!response.ok) {{
    const status = response.status;
    let detail = "";
    try {{
      const payload = await response.json();
      const nested = payload.detail && typeof payload.detail === "object"
        ? payload.detail
        : payload.error && typeof payload.error === "object"
          ? payload.error
          : payload;
      const candidate = nested.code ?? nested.message ?? nested.type;
      if (typeof candidate === "string") detail = candidate.slice(0, 160);
    }} catch {{
      await response.body?.cancel().catch(() => {{}});
    }}
    throw new Error(`ChatGPT Web conversation failed with status ${{status}}${{detail ? ` (${{detail}})` : ""}}`);
  }}
  draft.response = response;
  return true;
}})()"#,
        bridge_key = json_literal(FIRST_PARTY_BRIDGE_KEY),
        abort_key = json_literal(FIRST_PARTY_ABORT_KEY),
        request_key = json_literal(FIRST_PARTY_REQUEST_KEY),
        request_id = json_literal(request_id),
    );
    page.evaluate(&script, REQUEST_EVAL_TIMEOUT)
        .await
        .map(|_| ())
        .map_err(evaluate_message)
}

async fn read_conversation_response(page: &Page, request_id: &str) -> Result<String, String> {
    let script = format!(
        r#"(async () => {{
  const root = globalThis;
  const draft = (root[{request_key}])?.[{request_id}];
  const response = draft?.response;
  if (!(response instanceof Response)) throw new Error("ChatGPT Web conversation response is unavailable");
  const reader = response.body?.getReader();
  if (!reader) throw new Error("ChatGPT Web conversation returned an empty stream");
  const decoder = new TextDecoder();
  const chunks = [];
  let total = 0;
  try {{
    for (;;) {{
      const {{ done, value }} = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > {response_limit}) {{
        await reader.cancel().catch(() => {{}});
        throw new Error("ChatGPT Web conversation response exceeded the size limit");
      }}
      chunks.push(decoder.decode(value, {{ stream: true }}));
    }}
    chunks.push(decoder.decode());
  }} finally {{
    try {{ reader.releaseLock(); }} catch {{}}
  }}
  return chunks.join("");
}})()"#,
        request_key = json_literal(FIRST_PARTY_REQUEST_KEY),
        request_id = json_literal(request_id),
        response_limit = MAX_CONVERSATION_RESPONSE_BYTES,
    );
    page.evaluate(&script, REQUEST_EVAL_TIMEOUT)
        .await
        .map_err(evaluate_message)?
        .as_str()
        .map(str::to_string)
        .ok_or_else(|| "ChatGPT Web conversation returned an empty stream".to_string())
}

async fn cleanup_request(page: &Page, request_id: &str) {
    let script = format!(
        "(() => {{ const root = globalThis; const abortStore = root[{abort_key}]; const requestStore = root[{request_key}]; delete abortStore?.[{request_id}]; delete requestStore?.[{request_id}]; return true; }})()",
        abort_key = json_literal(FIRST_PARTY_ABORT_KEY),
        request_key = json_literal(FIRST_PARTY_REQUEST_KEY),
        request_id = json_literal(request_id),
    );
    let _ = page.evaluate(&script, EVAL_TIMEOUT).await;
}

async fn abort_first_party_turn(page: &Page, request_id: &str) {
    let script = format!(
        "(() => {{ const store = globalThis[{abort_key}]; store?.[{request_id}]?.abort(); return true; }})()",
        abort_key = json_literal(FIRST_PARTY_ABORT_KEY),
        request_id = json_literal(request_id),
    );
    let _ = page.evaluate(&script, EVAL_TIMEOUT).await;
}

fn page_locks() -> &'static Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>> {
    static LOCKS: OnceLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> = OnceLock::new();
    LOCKS.get_or_init(|| Mutex::new(HashMap::new()))
}

async fn run_serialized<F, T>(page: &Page, task: F) -> T
where
    F: std::future::Future<Output = T>,
{
    let key = page.target_id().to_string();
    let gate = {
        let mut locks = page_locks().lock().expect("page lock map poisoned");
        locks.entry(key.clone()).or_default().clone()
    };
    let guard = gate.lock().await;
    let result = task.await;
    drop(guard);
    if let Ok(mut locks) = page_locks().lock()
        && locks.get(&key).is_some_and(|entry| Arc::strong_count(entry) == 2)
    {
        locks.remove(&key);
    }
    result
}

pub(super) struct TurnInput<'a> {
    pub prompt: &'a str,
    pub attachments: &'a [FirstPartyAttachment],
    pub selection: &'a FirstPartyModel,
    pub plugin_hints: &'a [String],
}

/// Port of executeChatGptWebFirstPartyTurn: one serialized in-page turn.
pub(super) async fn execute_first_party_turn(
    page: &Page,
    input: TurnInput<'_>,
    policy: &NetworkPolicy<'_>,
    cancel: Option<&tokio_util::sync::CancellationToken>,
) -> Result<String, String> {
    if cancel.is_some_and(tokio_util::sync::CancellationToken::is_cancelled) {
        return Err("ChatGPT Web browser turn aborted".into());
    }
    let request_id = Uuid::new_v4().to_string();
    let abort_page = page.clone();
    let abort_id = request_id.clone();
    let abort_task = cancel.cloned().map(|token| {
        tokio::spawn(async move {
            token.cancelled().await;
            abort_first_party_turn(&abort_page, &abort_id).await;
        })
    });
    let outcome = run_serialized(page, async {
        ensure_first_party_bridge(page, policy).await?;
        let registered = register_attachments(page, &request_id, input.attachments).await?;
        upload_registered_attachments(&registered, input.attachments, policy, cancel).await?;
        let browser_registered = browser_registered(&registered, input.attachments);
        process_registered_attachments(page, &request_id, &browser_registered).await?;
        store_conversation_draft(
            page,
            input.prompt,
            &request_id,
            &browser_registered,
            input.selection,
            input.plugin_hints,
        )
        .await?;
        store_conversation_headers(page, &request_id).await?;
        submit_conversation_request(page, &request_id).await?;
        read_conversation_response(page, &request_id).await
    })
    .await;
    if let Some(task) = abort_task {
        task.abort();
    }
    cleanup_request(page, &request_id).await;
    outcome
}
