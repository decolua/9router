use super::show::{LIMIT, TOOLS, paths};
use clap::Parser;
use reqwest::{Client, RequestBuilder, header, redirect};
use serde::de::{self, Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Value, json};
use std::fmt;
use std::{
    env, fs,
    io::{self, IsTerminal, Read, Write},
    path::{Path, PathBuf},
    time::Duration,
};
use url::Url;
use uuid::Uuid;

type Object = Map<String, Value>;
type Checked<T> = Result<T, Issue>;
const DROID_ID_PREFIX: &str = "custom:9Router-";
const EXPLORER_DESCRIPTION: &str = "Fast explorer subagent for codebase exploration";
const EXPLORER_MODE: &str = "subagent";
const ROUTER: &str = "9router";
const COMPAT: &str = "openai-compatible";
const CLINE_TRACK: &str = "_9routerManagedV1";
const CLINE_MODES: [(&str, &str, &str); 2] = [
    ("actModeApiProvider", "openAiModelId", "actModeOpenAiBaseUrl"),
    ("planModeApiProvider", "planModeOpenAiModelId", "planModeOpenAiBaseUrl"),
];
const SONNET: &str = "ANTHROPIC_DEFAULT_SONNET_MODEL";
const OPUS: &str = "ANTHROPIC_DEFAULT_OPUS_MODEL";
const HAIKU: &str = "ANTHROPIC_DEFAULT_HAIKU_MODEL";
const CLAUDE_ACTIONS: [(&str, &str); 3] = [("Sonnet", SONNET), ("Opus", OPUS), ("Haiku", HAIKU)];
const TIERS: [&str; 4] = [
    "ANTHROPIC_DEFAULT_FABLE_MODEL",
    OPUS,
    SONNET,
    HAIKU,
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Target {
    Claude,
    Codex,
    Opencode,
    Droid,
    Crush,
    Kilo,
    ClineState,
    ClineSecrets,
    Pi,
    Omp,
}

pub(crate) struct OmpYaml;

impl OmpYaml {
    pub(crate) const LIMIT: u64 = 1024 * 1024;
    pub(crate) const MAX_FIELDS: usize = 16_384;
    pub(crate) const MAX_DEPTH: usize = 32;
    pub(crate) const MAX_FIELD_BYTES: usize = 256;
}
pub(crate) struct CodexConfig;
const CODEX_NOTICE: &str = "Codex: model, provider, subagent settings and credentials. Managed fields backup: config.toml.9router.bak. Reset restores unchanged managed fields only.";

#[derive(Debug, PartialEq, Eq)]
enum Issue {
    Unavailable,
    Duplicate,
    InvalidJson,
    InvalidYaml,
    InvalidCodex,
    WrongShape,
    InvalidOrigin,
    UnsafeModel,
    AmbiguousTarget,
    ClineIncomplete,
    ClineUnverified,
}
impl Issue {
    // Never include parser text, paths, keys or model values in terminal diagnostics.
    fn diagnostic(&self) -> &'static str {
        match self {
            Self::Unavailable => "Configuration unavailable",
            Self::Duplicate => "Duplicate configuration key",
            Self::InvalidCodex => "Cannot update Codex configuration; check TOML, permissions and backup conflicts",
            Self::InvalidYaml => "Invalid or unsupported OMP YAML",
            Self::InvalidJson => "Cannot parse configuration",
            Self::WrongShape => "Invalid configuration structure",
            Self::InvalidOrigin => "Invalid URL",
            Self::UnsafeModel => "Invalid model",
            Self::AmbiguousTarget => "Ambiguous configuration target",
            Self::ClineIncomplete => "Cannot reset Cline: both state and secrets files are required",
            Self::ClineUnverified => "Cannot verify Cline ownership; check managed settings, URL, --model and --api-key",
        }
    }
}
// Check decoded keys at every depth before inserting a second value.
struct Unique(Value);
struct JsonVisitor;
const DUPLICATE: &str = "duplicate object member";
impl<'de> Deserialize<'de> for Unique {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        d.deserialize_any(JsonVisitor)
    }
}
impl<'de> Visitor<'de> for JsonVisitor {
    type Value = Unique;
    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("JSON value")
    }
    fn visit_unit<E>(self) -> Result<Unique, E> {
        Ok(Unique(Value::Null))
    }
    fn visit_bool<E>(self, v: bool) -> Result<Unique, E> {
        Ok(Unique(v.into()))
    }
    fn visit_str<E>(self, v: &str) -> Result<Unique, E> {
        Ok(Unique(v.into()))
    }
    fn visit_u64<E>(self, v: u64) -> Result<Unique, E> {
        Ok(Unique(v.into()))
    }
    fn visit_i64<E>(self, v: i64) -> Result<Unique, E> {
        Ok(Unique(v.into()))
    }
    fn visit_f64<E>(self, v: f64) -> Result<Unique, E> {
        Ok(Unique(v.into()))
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut a: A) -> Result<Unique, A::Error> {
        let mut items = Vec::new();
        while let Some(Unique(item)) = a.next_element()? {
            items.push(item);
        }
        Ok(Unique(Value::Array(items)))
    }
    fn visit_map<A: MapAccess<'de>>(self, mut a: A) -> Result<Unique, A::Error> {
        let mut fields = Object::new();
        while let Some(key) = a.next_key::<String>()? {
            if fields.contains_key(&key) {
                return Err(de::Error::custom(DUPLICATE));
            }
            fields.insert(key, a.next_value::<Unique>()?.0);
        }
        Ok(Unique(Value::Object(fields)))
    }
}

// Compare decimal values without rounding the original through f64.
fn decimal_parts(token: &str) -> Option<(bool, String, i64)> {
    let negative = token.starts_with('-');
    let unsigned = token.strip_prefix('-').unwrap_or(token);
    let (mantissa, exponent) = match unsigned.split_once(['e', 'E']) {
        Some((m, e)) => (m, e.parse::<i64>().ok()?),
        None => (unsigned, 0),
    };
    let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let digits = format!("{whole}{fraction}");
    let digits = digits.trim_start_matches('0');
    if digits.is_empty() {
        return Some((negative, String::new(), 0));
    }
    let significant = digits.trim_end_matches('0');
    let power = exponent
        .checked_sub(i64::try_from(fraction.len()).ok()?)?
        .checked_add(i64::try_from(digits.len() - significant.len()).ok()?)?;
    Some((negative, significant.to_owned(), power))
}

fn check_number(token: &str) -> Checked<()> {
    if !token.contains(['.', 'e', 'E']) {
        if token.parse::<i64>().is_ok() || token.parse::<u64>().is_ok() {
            return Ok(());
        }
    } else {
        let number =
            serde_json::from_str::<serde_json::Number>(token).map_err(|_| Issue::InvalidJson)?;
        let original = decimal_parts(token).ok_or(Issue::InvalidJson)?;
        if decimal_parts(&number.to_string()) == Some(original) {
            return Ok(());
        }
    }
    Err(Issue::InvalidJson)
}

fn decode(raw: &str) -> Checked<Object> {
    let mut text = raw.as_bytes().to_vec();
    let mut quoted = false;
    let mut escaped = false;
    let mut previous: Option<usize> = None;
    let mut number_start = None;
    for i in 0..text.len() {
        let b = text[i];
        // Check raw tokens before decoding can hide precision loss.
        if !quoted {
            if matches!(b, b'-' | b'0'..=b'9' | b'.' | b'e' | b'E' | b'+') {
                if number_start.is_none() && matches!(b, b'-' | b'0'..=b'9') {
                    number_start = Some(i);
                }
            } else if let Some(start) = number_start.take() {
                check_number(&raw[start..i])?;
            }
        }
        if quoted {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                quoted = false;
            }
        } else if b == b'"' {
            quoted = true;
        } else if matches!(b, b'}' | b']') && previous.is_some_and(|j| text[j] == b',') {
            if let Some(j) = previous {
                match text[..j]
                    .iter()
                    .rev()
                    .copied()
                    .find(|c| !c.is_ascii_whitespace())
                {
                    Some(b'{' | b'[' | b',') | None => return Err(Issue::InvalidJson),
                    _ => text[j] = b' ',
                }
            }
        }
        if !b.is_ascii_whitespace() {
            previous = Some(i);
        }
    }
    match serde_json::from_slice::<Unique>(&text) {
        Ok(Unique(Value::Object(obj))) => Ok(obj),
        Ok(_) => Err(Issue::WrongShape),
        Err(e) if e.to_string().starts_with(DUPLICATE) => Err(Issue::Duplicate),
        Err(_) => Err(Issue::InvalidJson),
    }
}

fn object<'a>(root: &'a mut Object, name: &str) -> Checked<&'a mut Object> {
    root.entry(name)
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or(Issue::WrongShape)
}
fn is_droid_id(id: &str) -> bool {
    id.strip_prefix(DROID_ID_PREFIX).is_some_and(|index| {
        index == "0"
            || (!index.starts_with('0')
                && !index.starts_with('+')
                && index.parse::<usize>().is_ok())
    })
}

fn string<'a>(root: &'a Object, name: &str) -> Checked<Option<&'a str>> {
    root.get(name)
        .map(|v| v.as_str().ok_or(Issue::WrongShape))
        .transpose()
}
fn discard(root: &mut Object, names: &[&str]) {
    for name in names {
        root.shift_remove(*name);
    }
}
fn prune(root: &mut Object, name: &str) {
    if root
        .get(name)
        .and_then(Value::as_object)
        .is_some_and(Object::is_empty)
    {
        root.shift_remove(name);
    }
}

struct Choice<'a> {
    origin: &'a str,
    endpoint: String,
    model: &'a str,
    opencode_extra: &'a [String],
    explorer: Option<&'a str>,
    tiers: [Option<&'a str>; 4],
    tier_only: bool,
    quick_setup: bool,
    key: &'a str,
}
impl Choice<'_> {
    fn opencode_models(&self) -> impl Iterator<Item = &str> {
        std::iter::once(self.model).chain(self.opencode_extra.iter().map(String::as_str))
    }
}

fn fields(root: &Object, names: &[&str], valid: fn(&Value) -> bool) -> Checked<()> {
    if names
        .iter()
        .any(|name| root.get(*name).is_some_and(|v| !valid(v)))
    {
        return Err(Issue::WrongShape);
    }
    Ok(())
}

fn child<'a>(root: &'a Object, name: &str) -> Checked<Option<&'a Object>> {
    root.get(name)
        .map(|v| v.as_object().ok_or(Issue::WrongShape))
        .transpose()
}

// Validate touched fields before changing the candidate; absence is not null.
fn validate(target: Target, root: &Object, apply: Option<&Choice<'_>>, reset_origin: Option<&str>) -> Checked<()> {
    use Target::*;
    match target {
        Claude => {
            if apply.is_some() {
                fields(root, &["hasCompletedOnboarding"], Value::is_boolean)?;
            }
            if let Some(env) = child(root, "env")? {
                fields(env, &TIERS, Value::is_string)?;
                fields(
                    env,
                    &["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"],
                    Value::is_string,
                )?;
            }
        }
        Opencode => {
            string(root, "model")?;
            if let Some(agent) = child(root, "agent")? {
                if let Some(explorer) = child(agent, "explorer")? {
                    if apply.is_some()
                        || string(explorer, "model")?.is_some_and(|m| m.starts_with("9router/"))
                    {
                        fields(
                            explorer,
                            &["model", "mode", "description"],
                            Value::is_string,
                        )?;
                    }
                }
            }
            if let Some(providers) = child(root, "provider")? {
                if let Some(p) = child(providers, ROUTER)? {
                    string(p, "npm")?;
                    if let Some(options) = child(p, "options")? {
                        fields(options, &["baseURL", "apiKey"], Value::is_string)?;
                    }
                    if let Some(models) = child(p, "models")? {
                        for (name, model) in models {
                            if apply.is_some_and(|a| !a.opencode_models().any(|id| id == name.as_str())) {
                                continue;
                            }
                            let model = model.as_object().ok_or(Issue::WrongShape)?;
                            string(model, "name")?;
                            if let Some(modalities) = child(model, "modalities")? {
                                fields(modalities, &["input", "output"], |v| {
                                    v.as_array().is_some_and(|a| a.iter().all(Value::is_string))
                                })?;
                            }
                        }
                    }
                }
            }
        }
        Droid => {
            if let Some(old) = root.get("customModels") {
                for item in old.as_array().ok_or(Issue::WrongShape)? {
                    let row = item.as_object().ok_or(Issue::WrongShape)?;
                    let reserved = string(row, "id")?.is_some_and(is_droid_id);
                    if reserved || apply.is_some() {
                        fields(row, &["index"], Value::is_u64)?;
                    }
                    if reserved {
                        fields(
                            row,
                            &["model", "baseUrl", "apiKey", "displayName", "provider"],
                            Value::is_string,
                        )?;
                        fields(row, &["maxOutputTokens"], Value::is_u64)?;
                        fields(row, &["noImageSupport"], Value::is_boolean)?;
                    }
                }
            }
        }
        Crush | Pi => {
            let Some(providers) = child(root, "providers")? else {
                return Ok(());
            };
            let Some(p) = child(providers, ROUTER)? else {
                return Ok(());
            };
            let pi = matches!(target, Pi);
            fields(
                p,
                if pi {
                    &["baseUrl", "apiKey", "api"]
                } else {
                    &["base_url", "api_key", "type"]
                },
                Value::is_string,
            )?;
            if let Some(models) = p.get("models") {
                for model in models.as_array().ok_or(Issue::WrongShape)? {
                    if pi && model.is_string() {
                        continue;
                    }
                    let row = model.as_object().ok_or(Issue::WrongShape)?;
                    fields(row, &["id", "name"], Value::is_string)?;
                    fields(
                        row,
                        if pi {
                            &["contextWindow", "maxTokens"]
                        } else {
                            &["context_window"]
                        },
                        Value::is_u64,
                    )?;
                }
            }
        }
        Kilo => {
            for name in [COMPAT, ROUTER] {
                if name == ROUTER && apply.is_some() {
                    continue;
                }
                if let Some(entry) = child(root, name)? {
                    fields(
                        entry,
                        &["type", "apiKey", "baseUrl", "model"],
                        Value::is_string,
                    )?;
                }
            }
        }
        ClineState => {
            if let Some(a) = apply {
                for (_, _, name) in CLINE_MODES {
                    if !cline_destination_matches(root.get(name), a.origin) {
                        return Err(Issue::AmbiguousTarget);
                    }
                }
            }
            if apply.is_some() || managed_endpoint(string(root, "openAiBaseUrl")?, reset_origin) {
                fields(
                    root,
                    &[
                        "actModeApiProvider",
                        "planModeApiProvider",
                        "openAiBaseUrl",
                        "openAiModelId",
                        "planModeOpenAiModelId",
                    ],
                    Value::is_string,
                )?;
            }
        }
        Codex | Omp => return Err(Issue::WrongShape),
        ClineSecrets => {
            string(root, "openAiApiKey")?;
        }
    }
    Ok(())
}

fn cline_destination_matches(value: Option<&Value>, origin: &str) -> bool {
    value.is_none_or(|v| v.as_str().is_some_and(|url| {
        url == origin || url.strip_suffix('/') == Some(origin)
    }))
}

fn cline_stamp(field: &str, value: &Value) -> Value {
    let input = format!("{field}:{value}");
    let hash = ring::digest::digest(&ring::digest::SHA256, input.as_bytes());
    Value::String(hash.as_ref().iter().map(|b| format!("{b:02x}")).collect())
}

fn verify_cline_field(root: &Object, field: &str, mark: Option<&Value>) -> Checked<()> {
    let value = root.get(field).ok_or(Issue::ClineUnverified)?;
    if !value.as_str().is_some_and(|s| !s.trim().is_empty() && !s.chars().any(char::is_control))
        || mark != Some(&cline_stamp(field, value))
    {
        return Err(Issue::ClineUnverified);
    }
    Ok(())
}

fn cline_managed(root: &Object) -> Checked<bool> {
    let Some(marks) = child(root, CLINE_TRACK)? else { return Ok(false) };
    if !marks.contains_key("openAiBaseUrl")
        && !CLINE_MODES.iter().any(|&(_, model, _)| marks.contains_key(model))
    {
        return Ok(false);
    }
    for (provider, model, _) in CLINE_MODES {
        if string(root, provider)? != Some("openai") {
            return Err(Issue::ClineUnverified);
        }
        verify_cline_field(root, model, marks.get(model))?;
    }
    verify_cline_field(root, "openAiBaseUrl", marks.get("openAiBaseUrl"))?;
    Ok(true)
}

fn managed_endpoint(value: Option<&str>, expected: Option<&str>) -> bool {
    let Some(raw) = value else { return false };
    let Ok(url) = Url::parse(raw) else { return false };
    if let Some(origin) = expected {
        return raw.strip_prefix(origin).is_some_and(|path| matches!(path, "" | "/" | "/v1" | "/v1/"));
    }
    if !matches!(url.scheme(), "http" | "https")
        || !matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]" | "9router"))
        || url.port().map(|p| p.to_string()).as_deref() != Some(super::DEFAULT_PORT)
    {
        return false;
    }
    // Match the original spelling too: URL parsing can normalize paths and host aliases.
    raw.strip_prefix(url.origin().ascii_serialization().as_str())
        .is_some_and(|suffix| matches!(suffix, "" | "/" | "/v1" | "/v1/"))
}

fn reset_notice(target: Target) -> &'static str {
    match target {
        Target::Claude => "Claude: remove the URL, token and tier overrides only with a matching key.",
        Target::Kilo => "Kilo: remove managed fields only with matching --api-key and --model.",
        Target::ClineState => "Cline: reset only when both modes use the shared URL and match --model and --api-key.",
        Target::Codex => CODEX_NOTICE,
        Target::Omp => "OMP: remove only providers.9router in models.yml.",
        Target::Opencode => "OpenCode: remove the 9router provider and its main and explorer model selections.",
        Target::Droid => "Droid: remove custom models with reserved 9Router IDs.",
        Target::Crush | Target::Pi => "Remove only the 9router provider, including its models and key.",
        Target::ClineSecrets => "Cline: remove the managed shared OpenAI key.",
    }
}

fn describe_reset(target: Target) {
    eprintln!("{}", reset_notice(target));
    if target == Target::ClineState {
        eprintln!("Reset requires matching ownership records and the supplied URL, otherwise HTTP(S) localhost, 127.0.0.1, [::1] or 9router on port {}, root or /v1 only. Command-line arguments may be visible to other processes.", super::DEFAULT_PORT);
        return;
    }
    if matches!(target, Target::Claude | Target::Kilo) {
        eprintln!("Managed URL: supplied gateway, otherwise HTTP(S) localhost, 127.0.0.1, [::1] or 9router on port {}, root or /v1 only. Other URLs are skipped.", super::DEFAULT_PORT);
    }
    if matches!(target, Target::Claude | Target::Kilo) {
        eprintln!("Shared settings are skipped unless an existing --api-key matches. Command-line arguments may be visible to other processes.");
    }
}

fn matches_key(current: Option<&str>, expected: Option<&str>) -> bool {
    expected.is_some_and(|key| valid_key(key) && current == Some(key))
}

fn transform(
    target: Target,
    root: &mut Object,
    apply: Option<&Choice<'_>>,
    reset_key: Option<&str>,
    reset_model: Option<&str>,
    reset_origin: Option<&str>,
) -> Checked<bool> {
    validate(target, root, apply, reset_origin)?;
    match target {
        Target::Claude => {
            if let Some(a) = apply {
                if !a.tier_only {
                    root.insert("hasCompletedOnboarding".into(), true.into());
                }
                if a.tier_only && a.quick_setup && root.contains_key("apiKeyHelper") {
                    return Err(Issue::AmbiguousTarget);
                }
                let env = object(root, "env")?;
                if a.tier_only && a.quick_setup {
                    // Never redirect credentials or replace a destination changed since confirmation.
                    let protected = ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_CUSTOM_HEADERS"];
                    if env.iter().any(|(key, value)| {
                        protected.iter().any(|field| key.eq_ignore_ascii_case(field)) && value != ""
                    }) {
                        return Err(Issue::AmbiguousTarget);
                    }
                    env.insert("ANTHROPIC_BASE_URL".into(), json!(a.endpoint));
                    env.insert("ANTHROPIC_AUTH_TOKEN".into(), json!(a.key));
                } else if a.tier_only {
                    let base = string(env, "ANTHROPIC_BASE_URL")?.ok_or(Issue::InvalidOrigin)?;
                    let url = Url::parse(base).map_err(|_| Issue::InvalidOrigin)?;
                    if !matches!(url.scheme(), "http" | "https") || !url.has_host() {
                        return Err(Issue::InvalidOrigin);
                    }
                } else {
                    env.insert("ANTHROPIC_BASE_URL".into(), json!(a.endpoint));
                    env.insert("ANTHROPIC_AUTH_TOKEN".into(), json!(a.key));
                }
                if a.quick_setup {
                    env.insert("API_TIMEOUT_MS".into(), "600000".into());
                }
                for (key, value) in TIERS.into_iter().zip(a.tiers) {
                    if let Some(v) = value {
                        env.insert(key.into(), v.into());
                    } else if !a.tier_only && !a.quick_setup {
                        env.shift_remove(key);
                    }
                }
            } else if root.contains_key("env") {
                let env = object(root, "env")?;
                if !managed_endpoint(string(env, "ANTHROPIC_BASE_URL")?, reset_origin)
                    || !matches_key(string(env, "ANTHROPIC_AUTH_TOKEN")?, reset_key)
                {
                    eprintln!("Claude: skipped environment; URL or token ownership not verified");
                    return Ok(false);
                }
                discard(env, &TIERS);
                discard(env, &["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"]);
                prune(root, "env");
            }
        }
        Target::Opencode => {
            if let Some(a) = apply {
                let providers = object(root, "provider")?;
                let new = !providers.contains_key(ROUTER);
                let p = object(providers, ROUTER)?;
                if new {
                    p.insert("npm".into(), "@ai-sdk/openai-compatible".into());
                }
                let opts = object(p, "options")?;
                opts.insert("baseURL".into(), json!(a.endpoint));
                opts.insert("apiKey".into(), json!(a.key));
                let models = object(p, "models")?;
                for id in a.opencode_models() {
                    let model = object(models, id)?;
                    model.insert("name".into(), id.into());
                    let modalities = object(model, "modalities")?;
                    modalities.insert("input".into(), json!(["text", "image"]));
                    modalities.insert("output".into(), json!(["text"]));
                }
                root.insert("model".into(), json!(format!("9router/{}", a.model)));
                let explorer = format!("9router/{}", a.explorer.unwrap_or(a.model));
                let agent = object(object(root, "agent")?, "explorer")?;
                agent.entry("description").or_insert_with(|| EXPLORER_DESCRIPTION.into());
                agent.entry("mode").or_insert_with(|| EXPLORER_MODE.into());
                agent.insert("model".into(), explorer.into());
            } else {
                if root.contains_key("provider") {
                    object(root, "provider")?.shift_remove(ROUTER);
                }
                if string(root, "model")?.is_some_and(|s| s.starts_with("9router/")) {
                    root.shift_remove("model");
                }
                if root.contains_key("agent") {
                    let agent = object(root, "agent")?;
                    if agent.contains_key("explorer")
                        && string(object(agent, "explorer")?, "model")?
                            .is_some_and(|s| s.starts_with("9router/"))
                    {
                        let explorer = object(agent, "explorer")?;
                        explorer.shift_remove("model");
                        if string(explorer, "description")? == Some(EXPLORER_DESCRIPTION) {
                            explorer.shift_remove("description");
                        }
                        if explorer.len() == 1 && string(explorer, "mode")? == Some(EXPLORER_MODE) {
                            explorer.shift_remove("mode");
                        }
                        prune(agent, "explorer");
                        prune(root, "agent");
                    }
                }
            }
        }
        Target::Droid => {
            let mut items = Vec::new();
            if let Some(old) = root.get("customModels") {
                for item in old.as_array().ok_or(Issue::WrongShape)? {
                    let row = item.as_object().ok_or(Issue::WrongShape)?;
                    if !string(row, "id")?.is_some_and(is_droid_id) {
                        items.push(item.clone());
                    }
                }
            }
            if let Some(a) = apply {
                let used: std::collections::HashSet<u64> = items.iter()
                    .filter_map(|item| item.get("index").and_then(Value::as_u64))
                    .collect();
                let index = (0..=items.len() as u64)
                    .find(|i| !used.contains(i))
                    .ok_or(Issue::AmbiguousTarget)?;
                items.insert(0, json!({
                    "model": a.model, "id": format!("{DROID_ID_PREFIX}{index}"), "index": index,
                    "baseUrl": a.endpoint, "apiKey": a.key, "displayName": a.model,
                    "maxOutputTokens": 131072, "noImageSupport": false, "provider": "openai"
                }));
            }
            if items.is_empty() {
                root.shift_remove("customModels");
            } else {
                root.insert("customModels".into(), Value::Array(items));
            }
        }
        Target::Crush | Target::Pi => {
            if let Some(a) = apply {
                let providers = object(root, "providers")?;
                let p = object(providers, ROUTER)?;
                let models = p.entry("models").or_insert_with(|| json!([]))
                    .as_array_mut().ok_or(Issue::WrongShape)?;
                // Both tools use the first model as the main selection.
                let mut selected = None;
                for (index, item) in models.iter().enumerate() {
                    let id = item.as_str().or_else(|| item.get("id")?.as_str());
                    if id == Some(a.model) && selected.replace(index).is_some() {
                        return Err(Issue::AmbiguousTarget);
                    }
                }
                let mut model = match selected.map(|index| models.remove(index)) {
                    Some(Value::Object(row)) => row,
                    Some(Value::String(_)) | None => Object::new(),
                    _ => return Err(Issue::WrongShape),
                };
                model.insert("id".into(), a.model.into());
                model.entry("name").or_insert_with(|| a.model.into());
                let (kind, protocol, url, key, window) = if target == Target::Crush {
                    ("type", "openai-compat", "base_url", "api_key", "context_window")
                } else {
                    model.entry("maxTokens").or_insert_with(|| json!(16384));
                    ("api", "openai-completions", "baseUrl", "apiKey", "contextWindow")
                };
                model.entry(window).or_insert_with(|| json!(128000));
                models.insert(0, Value::Object(model));
                p.insert(kind.into(), protocol.into());
                p.insert(url.into(), json!(a.endpoint));
                p.insert(key.into(), json!(a.key));
            } else {
                if !root.contains_key("providers") {
                    return Ok(false);
                }
                let providers = object(root, "providers")?;
                if !providers.contains_key(ROUTER) {
                    return Ok(false);
                }
                object(providers, ROUTER)?;
                providers.shift_remove(ROUTER);
                prune(root, "providers");
            }
        }
        Target::Kilo => {
            if let Some(a) = apply {
                let entry = object(root, COMPAT)?;
                if string(entry, "baseURL")?.is_some_and(|url| url != a.endpoint.as_str()) {
                    return Err(Issue::AmbiguousTarget);
                }
                // An identical legacy spelling must not make our own reset ambiguous.
                entry.shift_remove("baseURL");
                entry.insert("type".into(), "api-key".into());
                entry.insert("apiKey".into(), a.key.into());
                entry.insert("baseUrl".into(), json!(a.endpoint));
                entry.insert("model".into(), a.model.into());
            } else {
                for name in [COMPAT, ROUTER] {
                    let Some(entry) = child(root, name)? else { continue };
                    if !managed_endpoint(string(entry, "baseUrl")?, reset_origin)
                        || entry.contains_key("baseURL")
                        || string(entry, "type")? != Some("api-key")
                        || !matches_key(string(entry, "apiKey")?, reset_key)
                        || reset_model.is_none()
                        || string(entry, "model")? != reset_model
                    {
                        eprintln!("Kilo: skipped {name}; ownership or type not verified");
                        continue;
                    }
                    discard(object(root, name)?, &["type", "apiKey", "baseUrl", "model"]);
                    prune(root, name);
                }
            }
        }
        Target::ClineState => {
            let Some(a) = apply else {
                let origin = string(root, "openAiBaseUrl")?
                    .filter(|url| managed_endpoint(Some(url), reset_origin))
                    .ok_or(Issue::ClineUnverified)?;
                for (provider, model, override_url) in CLINE_MODES {
                    if !cline_destination_matches(root.get(override_url), origin)
                        || string(root, provider)? != Some("openai")
                        || reset_model.is_none()
                        || string(root, model)? != reset_model
                    {
                        return Err(Issue::ClineUnverified);
                    }
                }
                for (provider, model, _) in CLINE_MODES {
                    root.shift_remove(model);
                    root.insert(provider.into(), "cline".into());
                }
                root.shift_remove("openAiBaseUrl");
                if let Some(marks) = root.get_mut(CLINE_TRACK).and_then(Value::as_object_mut) {
                    for (_, model, _) in CLINE_MODES {
                        marks.shift_remove(model);
                    }
                    marks.shift_remove("openAiBaseUrl");
                    prune(root, CLINE_TRACK);
                }
                return Ok(true);
            };
            root.insert("openAiBaseUrl".into(), a.origin.into());
            for (provider, model, _) in CLINE_MODES {
                root.insert(model.into(), a.model.into());
                root.insert(provider.into(), "openai".into());
            }
            for field in CLINE_MODES.into_iter().map(|(_, model, _)| model).chain(["openAiBaseUrl"]) {
                let mark = cline_stamp(field, &root[field]);
                object(root, CLINE_TRACK)?.insert(field.into(), mark);
            }
        }
        Target::Codex | Target::Omp => return Err(Issue::WrongShape),
        Target::ClineSecrets => {
            if let Some(a) = apply {
                let key = json!(a.key);
                root.insert(CLINE_TRACK.into(), cline_stamp("openAiApiKey", &key));
                root.insert("openAiApiKey".into(), key);
            } else {
                if !matches_key(string(root, "openAiApiKey")?, reset_key) {
                    return Err(Issue::ClineUnverified);
                }
                root.shift_remove("openAiApiKey");
                root.shift_remove(CLINE_TRACK);
            }
        }
    }
    Ok(true)
}

fn server_model(tool: Target, data: &Value) -> Option<&str> {
    let config = &data["config"];
    let settings = &data["settings"];
    let model = match tool {
        Target::Codex => data["codex"]["activeModel"].as_str().filter(|m| CodexConfig::valid(m))?,
        Target::Opencode => config["model"].as_str()?.strip_prefix("9router/")?,
        Target::Droid => {
            let mut found = None;
            for row in settings["customModels"].as_array()? {
                if row.is_null() {
                    return None;
                }
                let id = &row["id"];
                if !id.is_null() && is_droid_id(id.as_str()?) {
                    found = row["model"].as_str();
                    break;
                }
            }
            found?
        }
        Target::Crush | Target::Pi => {
            let models = &config["providers"][ROUTER]["models"];
            let first = models.get(0).or_else(|| models.get("0"))?;
            if tool == Target::Pi && first.is_string() {
                first.as_str()?
            } else {
                first["id"].as_str()?
            }
        }
        Target::ClineState if settings["actModeApiProvider"] == "openai" => {
            settings["openAiModelId"].as_str()?
        }
        _ => return None,
    };
    (!model.is_empty()).then_some(model)
}

/// Configure selected CLI tools. Confirm interactively or explicitly with --yes.
#[derive(Parser)]
#[command(bin_name = "9router connect", disable_help_flag = true)]
struct Options {
    /// Confirm changes to the specified tools without prompting. Requires --tools.
    #[arg(long, requires = "tools", conflicts_with_all = ["save", "print_env"])]
    yes: bool,
    server_url: Option<String>,
    /// Print help
    #[arg(short, long, action = clap::ArgAction::Count)]
    help: u8,
    /// claude, codex, opencode, droid, crush, kilo, cline, pi, omp (oh-my-pi, automatic model discovery) or all
    #[arg(long, overrides_with = "tools")]
    tools: Option<String>,
    /// Skip dashboard login. Command-line arguments may be visible to other processes.
    #[arg(long, conflicts_with = "password")]
    api_key: Option<String>,
    /// Save the verified dashboard password in the OS credential store for this server.
    #[arg(long, conflicts_with_all = ["api_key", "reset"])]
    save: bool,
    /// Reveal OPENAI_BASE_URL and OPENAI_API_KEY on the interactive terminal.
    #[arg(long, conflicts_with = "reset")]
    print_env: bool,
    /// Dashboard password (default: NINE_ROUTER_PASSWORD, saved login or hidden prompt). Arguments may be visible to other processes.
    #[arg(long)]
    password: Option<String>,
    #[arg(long)]
    key_name: Option<String>,
    #[arg(long, overrides_with = "model")]
    model: Option<String>,
    #[arg(long, overrides_with = "fable")]
    fable: Option<String>,
    #[arg(long, overrides_with = "opus")]
    opus: Option<String>,
    #[arg(long, overrides_with = "sonnet")]
    sonnet: Option<String>,
    #[arg(long, overrides_with = "haiku")]
    haiku: Option<String>,
    /// Remove managed settings and associated credentials without contacting the server.
    #[arg(long, overrides_with = "reset")]
    reset: bool,
}

fn prompt(message: &str) -> Result<String, &'static str> {
    eprint!("{message} ");
    let mut line = String::new();
    if io::stdin()
        .read_line(&mut line)
        .map_err(|_| "Input failed")?
        == 0
    {
        return Err("Cancelled");
    }
    Ok(line.trim().to_owned())
}

#[cfg(any(unix, windows))]
fn interactive<T>(read: impl FnOnce() -> Result<T, &'static str>) -> Result<T, &'static str> {
    #[cfg(unix)]
    {
        let _guard = super::Mode::enter().ok_or("Cannot secure terminal input")?;
        // Read cancellation as input so the mode guard can restore echo.
        if !super::Mode::stty().args(["-isig", "-echo", "-echonl"]).status().is_ok_and(|s| s.success()) {
            return Err("Cannot secure terminal input");
        }
        read()
    }
    #[cfg(windows)]
    {
        let _guard = super::windows_console::Mode::enter().ok_or("Cannot secure terminal input")?;
        read()
    }
}

#[cfg(not(any(unix, windows)))]
fn interactive<T>(_: impl FnOnce() -> Result<T, &'static str>) -> Result<T, &'static str> {
    Err("Interactive input unavailable on this platform")
}

fn input_byte() -> Result<u8, &'static str> {
    let mut buf = [0];
    io::stdin().read_exact(&mut buf).map_err(|_| "Input failed")?;
    match buf[0] {
        3 | 4 => Err("Cancelled"),
        byte => Ok(byte),
    }
}

fn prompt_password() -> Result<String, &'static str> {
    prompt_hidden("9router dashboard password (hidden):")
}

fn prompt_hidden(label: &str) -> Result<String, &'static str> {
    const PASSWORD_LIMIT: usize = 4096;
    let result = interactive(|| {
        eprint!("{label} ");
        let mut bytes = Vec::new();
        loop {
            match input_byte()? {
                b'\r' | b'\n' if bytes.is_empty() => return Err("Cancelled"),
                b'\r' | b'\n' => return String::from_utf8(bytes).map_err(|_| "Invalid password input"),
                27 => return Err("Cancelled"),
                8 | 127 => {
                    while let Some(byte) = bytes.pop() {
                        if byte & 0xc0 != 0x80 { break; }
                    }
                }
                byte if byte.is_ascii_control() || bytes.len() >= PASSWORD_LIMIT => {
                    return Err("Invalid password input");
                }
                byte => bytes.push(byte),
            }
        }
    });
    eprintln!();
    result
}

fn prompt_tools() -> Result<String, &'static str> {
    interactive(|| {
        let mut selected: Vec<_> = TOOLS.iter().map(|tool| tool.0 == "claude").collect();
        let mut cursor = 0;
        eprintln!("Select CLI tools (up/down or j/k, space to toggle, enter to confirm, q to cancel)");
        loop {
            for (i, (_, name, _)) in TOOLS.iter().enumerate() {
                let marker = if i == cursor { '>' } else { ' ' };
                let check = if selected[i] { 'x' } else { ' ' };
                eprintln!("{marker} [{check}] {name}");
            }
            let mut key = input_byte()?;
            if key == 27 {
                if !matches!(input_byte()?, b'[' | b'O') { return Err("Cancelled"); }
                key = match input_byte()? {
                    b'A' => b'k',
                    b'B' => b'j',
                    _ => 0,
                };
            }
            match key {
                b'q' => return Err("Cancelled"),
                b'j' => cursor = (cursor + 1) % TOOLS.len(),
                b'k' => cursor = (cursor + TOOLS.len() - 1) % TOOLS.len(),
                b' ' => selected[cursor] = !selected[cursor],
                b'\r' | b'\n' => {
                    let ids: Vec<_> = TOOLS.iter().zip(&selected)
                        .filter_map(|(tool, &on)| on.then_some(tool.0)).collect();
                    if !ids.is_empty() { return Ok(ids.join(",")); }
                    eprintln!("Select at least one tool");
                    continue;
                }
                _ => (),
            }
            eprint!("\x1b[{}A", TOOLS.len());
        }
    })
}

fn selection(raw: &str) -> Result<Vec<(&'static str, Target, Vec<PathBuf>)>, &'static str> {
    let home = env::home_dir()
        .filter(|p| p.is_absolute())
        .ok_or("Invalid home directory")?;
    let mut selected = Vec::new();
    for name in raw.split(',') {
        let lower = name.trim().to_ascii_lowercase();
        let id = match lower.as_str() {
            "" => continue,
            "claude-code" | "claudecode" => "claude",
            "factory" => "droid",
            "kilocode" => "kilo",
            "pi-coding-agent" => "pi",
            "oh-my-pi" => "omp",
            other => other,
        };
        if id != "all" && !TOOLS.iter().any(|t| t.0 == id) {
            return Err("Unknown or unsupported tool. See 9router connect --help");
        }
        selected.push(id.to_owned());
    }
    if selected.is_empty() {
        return Err("Select at least one tool");
    }
    let mut result = Vec::new();
    for &(id, _, path) in TOOLS {
        if !selected.iter().any(|s| s == id || s == "all") {
            continue;
        }
        let target = match id {
            "claude" => Target::Claude,
            "codex" => Target::Codex,
            "opencode" => Target::Opencode,
            "droid" => Target::Droid,
            "crush" => Target::Crush,
            "kilo" => Target::Kilo,
            "cline" => Target::ClineState,
            "pi" => Target::Pi,
            "omp" => Target::Omp,
            _ => continue,
        };
        result.push((id, target, paths(&home, id, path)));
    }
    Ok(result)
}

fn safe_path(path: &Path) -> Checked<()> {
    if !path.is_absolute()
        || path
            .components()
            .any(|p| p == std::path::Component::ParentDir)
    {
        return Err(Issue::AmbiguousTarget);
    }
    for dir in path.ancestors().skip(1) {
        match dir.symlink_metadata() {
            Ok(m) if m.is_dir() => (),
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            _ => return Err(Issue::AmbiguousTarget),
        }
    }
    Ok(())
}

impl From<io::Error> for Issue {
    fn from(_: io::Error) -> Self {
        Self::Unavailable
    }
}

fn snapshot(path: &Path) -> Checked<Option<Vec<u8>>> {
    snapshot_with_limit(path, LIMIT)
}

fn snapshot_with_limit(path: &Path, limit: u64) -> Checked<Option<Vec<u8>>> {
    inspect_file(path, limit, false)
}

const PRIVATE_MODE: u32 = 0o600;

fn inspect_file(path: &Path, limit: u64, require_write: bool) -> Checked<Option<Vec<u8>>> {
    safe_path(path)?;
    let meta = match path.symlink_metadata() {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        other => other?,
    };
    if !meta.is_file() || meta.len() > limit {
        return Err(Issue::Unavailable);
    }
    // Rename only checks directory permissions; probe the existing file without truncating it.
    let file = fs::OpenOptions::new().read(true).write(require_write).open(path)?;
    let actual = file.metadata()?;
    if require_write && actual.permissions().readonly() {
        return Err(Issue::Unavailable);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        // Even privileged callers must not add owner access when replacing a file.
        if require_write && actual.mode() & PRIVATE_MODE != PRIVATE_MODE {
            return Err(Issue::Unavailable);
        }
        if actual.nlink() != 1 || actual.dev() != meta.dev() || actual.ino() != meta.ino() {
            return Err(Issue::AmbiguousTarget);
        }
    }
    let mut data = Vec::new();
    file.take(limit + 1).read_to_end(&mut data)?;
    if data.len() as u64 > limit {
        return Err(Issue::Unavailable);
    }
    Ok(Some(data))
}

fn put(path: &Path, before: Option<&[u8]>, bytes: &[u8], cline: bool) -> Checked<()> {
    safe_path(path)?;
    let dir = path.parent().ok_or(Issue::Unavailable)?;
    let mut dirs = fs::DirBuilder::new();
    let mut opts = fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
        dirs.mode(0o700);
        opts.mode(PRIVATE_MODE);
    }
    dirs.recursive(true).create(dir)?;
    safe_path(path)?;
    let tmp = dir.join(format!(".9router-{}", Uuid::new_v4()));
    let mut file = opts.create_new(true).write(true).open(&tmp)?;
    let result = (|| -> Checked<()> {
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        if inspect_file(path, LIMIT, cline && before.is_some())?.as_deref() != before {
            return Err(Issue::AmbiguousTarget);
        }
        if before.is_none() {
            fs::hard_link(&tmp, path)?;
        } else {
            fs::rename(&tmp, path)?;
        }
        Ok(())
    })();
    if result.is_err() || before.is_none() {
        if fs::remove_file(tmp).is_err() {
            eprintln!("Temporary file cleanup failed");
        }
    }
    result
}

struct Change<'a> {
    path: &'a Path,
    before: Option<Vec<u8>>,
    after: Vec<u8>,
}

fn codex_home(files: &[PathBuf]) -> Checked<PathBuf> {
    let home = env::home_dir().filter(|p| p.is_absolute()).ok_or(Issue::Unavailable)?;
    if files != [home.join(".codex/config.toml")].as_slice() {
        return Err(Issue::AmbiguousTarget);
    }
    Ok(home)
}

fn configure(
    target: Target,
    files: &[PathBuf],
    choice: Option<&Choice<'_>>,
    reset_key: Option<&str>,
    reset_model: Option<&str>,
    reset_origin: Option<&str>,
) -> Checked<bool> {
    if target == Target::Codex {
        let home = codex_home(files)?;
        let body = match choice {
            Some(a) if CodexConfig::valid(a.model) => {
                json!({"baseUrl": a.origin, "apiKey": a.key, "model": a.model})
            }
            Some(_) => return Err(Issue::UnsafeModel),
            None => Value::Null,
        };
        return CodexConfig::apply(&home, &body, choice.is_none()).map_err(|_| Issue::InvalidCodex);
    }
    #[cfg(any(
        target_vendor = "apple",
        all(
            target_os = "linux",
            any(
                target_arch = "x86",
                target_arch = "x86_64",
                target_arch = "arm",
                target_arch = "aarch64",
                target_arch = "riscv64"
            )
        )
    ))]
    let _omp_guard = if target == Target::Omp {
        let home = env::home_dir().filter(|p| p.is_absolute()).ok_or(Issue::Unavailable)?;
        if files != [home.join(OmpYaml::PATH)].as_slice() {
            return Err(Issue::AmbiguousTarget);
        }
        let Some(guard) = OmpYaml::lock(&home, choice.is_some()).map_err(|_| Issue::Unavailable)? else {
            return Ok(false);
        };
        Some(guard)
    } else {
        None
    };
    let mut changes = Vec::new();
    if target == Target::ClineState && (files.len() != 2 || files[0] == files[1]) {
        return Err(Issue::AmbiguousTarget);
    }
    let mut cline_guard = None;
    let mut managed_cline = false;
    let mut cline_destination_changed = false;
    for (i, path) in files.iter().enumerate() {
        let kind = match (target, i) {
            (Target::ClineSecrets, _) => return Err(Issue::AmbiguousTarget),
            (_, 0) => target,
            (Target::ClineState, 1) => Target::ClineSecrets,
            _ => return Err(Issue::AmbiguousTarget),
        };
        let limit = if kind == Target::Omp { OmpYaml::LIMIT } else { LIMIT };
        let before = snapshot_with_limit(path, limit)?;
        if kind == Target::Omp {
            let raw = before.as_deref().unwrap_or_default();
            let after = OmpYaml::update(raw, choice.map(|a| (a.origin, a.key)))
                .map_err(|_| Issue::InvalidYaml)?;
            if after != raw {
                if after.len() as u64 > limit {
                    return Err(Issue::Unavailable);
                }
                changes.push(Change { path, before, after });
            }
            continue;
        }
        let mut root = match &before {
            Some(data) => decode(std::str::from_utf8(data).map_err(|_| Issue::InvalidJson)?)?,
            None if choice.is_none() => {
                if kind == Target::ClineSecrets {
                    return Err(Issue::ClineIncomplete);
                }
                return Ok(false);
            }
            None => Object::new(),
        };
        if kind == Target::ClineState {
            if choice.is_none()
                && !root.contains_key(CLINE_TRACK)
                && string(&root, "actModeApiProvider")? != Some("openai")
            {
                return Ok(false);
            }
            managed_cline = cline_managed(&root)?;
            if !managed_cline
                && (choice.is_none()
                    || root.contains_key("openAiBaseUrl")
                    || CLINE_MODES.into_iter().any(|(provider, model, _)| {
                        root.get(provider).is_some_and(|value| value != "cline")
                            || root.contains_key(model)
                    }))
            {
                return Err(Issue::ClineUnverified);
            }
        } else if kind == Target::ClineSecrets {
            if managed_cline != root.contains_key(CLINE_TRACK)
                || (!managed_cline && root.contains_key("openAiApiKey"))
            {
                return Err(Issue::ClineUnverified);
            }
            if managed_cline {
                verify_cline_field(&root, "openAiApiKey", root.get(CLINE_TRACK))?;
            }
        }
        let original = root.clone();
        if !transform(kind, &mut root, choice, reset_key, reset_model, reset_origin)? {
            return Ok(false);
        }
        if root == original {
            if target == Target::ClineState {
                cline_guard = Some((path, before));
            }
            continue;
        }
        if kind == Target::ClineState {
            cline_destination_changed = original.get("openAiBaseUrl") != root.get("openAiBaseUrl");
        } else if kind == Target::ClineSecrets && choice.is_some() && cline_destination_changed
            && string(&original, "openAiApiKey")?.is_some_and(|key| !key.is_empty())
        {
            // Neither write order can safely swap a live key and its destination.
            return Err(Issue::AmbiguousTarget);
        }
        let after = serde_json::to_vec_pretty(&root).map_err(|_| Issue::InvalidJson)?;
        if after.len() as u64 > LIMIT {
            return Err(Issue::Unavailable);
        }
        changes.push(Change {
            path,
            before,
            after,
        });
    }
    if target == Target::ClineState && choice.is_none() {
        // Remove the key before restoring the default destination.
        changes.reverse();
    }
    let cline = target == Target::ClineState;
    if cline {
        // Check both changes before creating backups or committing either half.
        for change in &changes {
            if inspect_file(change.path, LIMIT, change.before.is_some())? != change.before {
                return Err(Issue::AmbiguousTarget);
            }
        }
    }
    for change in changes.iter().filter(|_| choice.is_some()) {
        if let Some(old) = &change.before {
            let mut name = change.path.as_os_str().to_owned();
            name.push(".bak-9router");
            let backup = PathBuf::from(name);
            match backup.symlink_metadata() {
                Err(e) if e.kind() == io::ErrorKind::NotFound => put(&backup, None, old, false)?,
                Ok(meta) if meta.is_file() => (),
                _ => return Err(Issue::AmbiguousTarget),
            }
        }
    }
    for (index, change) in changes.iter().enumerate() {
        // Recheck the companion even when only the shared key changes.
        let result = (|| -> Checked<()> {
            if let Some((path, expected)) = &cline_guard {
                if snapshot(path)?.as_deref() != expected.as_deref() {
                    return Err(Issue::AmbiguousTarget);
                }
            }
            if target == Target::ClineState && changes.len() == 2 {
                let companion = &changes[1 - index];
                let expected = if index == 0 {
                    companion.before.as_deref()
                } else {
                    Some(companion.after.as_slice())
                };
                if snapshot(companion.path)?.as_deref() != expected {
                    return Err(Issue::AmbiguousTarget);
                }
            }
            put(change.path, change.before.as_deref(), &change.after, cline)
        })();
        if let Err(err) = result {
            for prior in changes[..index].iter().rev() {
                if target == Target::ClineState && snapshot(change.path)? != change.before {
                    eprintln!("Cline: rollback skipped; companion configuration changed");
                    return Err(err);
                }
                let restored = match &prior.before {
                    Some(old) => put(prior.path, Some(&prior.after), old, cline),
                    None if inspect_file(prior.path, LIMIT, cline)?.as_ref() == Some(&prior.after) => {
                        fs::remove_file(prior.path).map_err(Issue::from)
                    }
                    None => Err(Issue::AmbiguousTarget),
                };
                if restored.is_err() {
                    eprintln!("Rollback failed; check backups");
                }
            }
            return Err(err);
        }
    }
    Ok(!changes.is_empty())
}

async fn send(req: RequestBuilder) -> Result<reqwest::Response, &'static str> {
    req
        .header(header::ACCEPT, "application/json")
        .send()
        .await
        .map_err(|_| "Cannot reach server")
}

async fn request(
    req: RequestBuilder,
    status: u16,
) -> Result<(header::HeaderMap, Value), &'static str> {
    let res = send(req).await?;
    match res.status().as_u16() {
        actual if actual == status => {}
        401 if status == 200 => {
            return Err("Unauthorized listing API keys — wrong password or session rejected");
        }
        401 | 403 => return Err("API key access denied — administrator session required"),
        _ => return Err("Server rejected request"),
    }
    read_json(res).await
}

async fn read_json(mut res: reqwest::Response) -> Result<(header::HeaderMap, Value), &'static str> {
    let mut buf = Vec::new();
    while let Some(chunk) = res
        .chunk()
        .await
        .map_err(|_| "Cannot read server response")?
    {
        if buf.len() + chunk.len() > LIMIT as usize {
            return Err("Server response too large");
        }
        buf.extend_from_slice(&chunk);
    }
    Ok((
        res.headers().clone(),
        serde_json::from_slice(&buf).map_err(|_| "Invalid server response")?,
    ))
}

fn unexpired_key(key: &Value) -> bool {
    let status = &key["limitStatus"];
    if !matches!(status, Value::Null | Value::Object(_))
        || !matches!(&status["expired"], Value::Null | Value::Bool(false))
    {
        return false;
    }
    let raw = &key["expiresAt"];
    let reported = &status["expiresAt"];
    let now = chrono::Utc::now();
    if raw == reported || status.get("expiresAt").is_none() || key.get("expiresAt").is_none() {
        return match if raw.is_null() { reported } else { raw } {
            Value::Null => true,
            Value::String(s) => !crate::proxy::key_expired(Some(s), now),
            _ => false,
        };
    }
    let (Some(raw), Some(reported)) = (raw.as_str(), reported.as_str()) else {
        return false;
    };
    let local_time = |s: &str| {
        matches!(s.as_bytes().get(10), Some(b'T' | b't' | b' '))
            && s.as_bytes()[..10].iter().enumerate().all(|(i, b)| match i {
                4 | 7 => *b == b'-',
                _ => b.is_ascii_digit(),
            })
            && !s[11..].contains(['Z', 'z', '+', '-'])
    };
    if local_time(reported) {
        return false;
    }
    let instant = |s: &str| {
        let iso = crate::proxy::key_expiry_iso(s)?;
        chrono::DateTime::parse_from_rfc3339(&iso).ok()
    };
    let Some(deadline) = instant(reported) else {
        return false;
    };
    if deadline <= now {
        return false;
    }
    if !local_time(raw) {
        return instant(raw) == Some(deadline);
    }
    // Compare the server's wall clock to its UTC instant without applying the client's zone.
    if status["expired"] != false || chrono::DateTime::parse_from_rfc3339(reported).is_err() {
        return false;
    }
    let Some(wall) = instant(&format!("{raw}Z")) else {
        return false;
    };
    const MIN_ZONE_HOURS: i64 = -12;
    const MAX_ZONE_HOURS: i64 = 14;
    let offset = wall - deadline;
    (chrono::Duration::hours(MIN_ZONE_HOURS)..=chrono::Duration::hours(MAX_ZONE_HOURS))
        .contains(&offset)
        && offset == chrono::Duration::minutes(offset.num_minutes())
}

const STORE_ERROR: &str = "Cannot save dashboard password in the OS credential store";

#[cfg(target_os = "macos")]
mod login_store {
    use std::{ffi::c_void, ptr};
    type Ref = *mut c_void;
    const SERVICE: &[u8] = b"9router.connect";
    const NOT_FOUND: i32 = -25300;

    #[link(name = "Security", kind = "framework")]
    unsafe extern "C" {
        fn SecKeychainFindGenericPassword(chain: Ref, sl: u32, service: *const u8,
            al: u32, account: *const u8, len: *mut u32, data: *mut Ref, item: *mut Ref) -> i32;
        fn SecKeychainAddGenericPassword(chain: Ref, sl: u32, service: *const u8,
            al: u32, account: *const u8, len: u32, data: *const u8, item: *mut Ref) -> i32;
        fn SecKeychainItemModifyAttributesAndData(item: Ref, attrs: Ref, len: u32, data: *const u8) -> i32;
        fn SecKeychainItemFreeContent(attrs: Ref, data: Ref) -> i32;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" { fn CFRelease(item: Ref); }

    pub fn access(origin: &str, save: Option<&str>) -> Result<Option<String>, ()> {
        let sl = SERVICE.len() as u32;
        let al = u32::try_from(origin.len()).map_err(|_| ())?;
        let null = ptr::null_mut();
        let (mut item, mut data, mut len) = (null, null, 0);
        // Security owns the returned buffer and retained item until the matching releases below.
        unsafe {
            let status = SecKeychainFindGenericPassword(null, sl, SERVICE.as_ptr(), al,
                origin.as_ptr(), &mut len, &mut data, &mut item);
            if status != 0 && status != NOT_FOUND { return Err(()); }
            let old = if data.is_null() {
                None
            } else {
                let bytes = std::slice::from_raw_parts(data.cast::<u8>(), len as usize);
                let value = std::str::from_utf8(bytes).ok().map(str::to_owned);
                SecKeychainItemFreeContent(null, data);
                value
            };
            let result = match save {
                None => Ok(old),
                Some(password) => u32::try_from(password.len()).map_err(|_| ()).and_then(|size| {
                    let rc = if status == NOT_FOUND {
                        SecKeychainAddGenericPassword(null, sl, SERVICE.as_ptr(), al,
                            origin.as_ptr(), size, password.as_ptr(), ptr::null_mut())
                    } else {
                        SecKeychainItemModifyAttributesAndData(item, null, size, password.as_ptr())
                    };
                    (rc == 0).then_some(None).ok_or(())
                }),
            };
            if !item.is_null() { CFRelease(item); }
            result
        }
    }
}

#[cfg(windows)]
mod login_store {
    use std::{ffi::c_void, ptr};
    #[repr(C)]
    struct Credential {
        flags: u32, kind: u32, target: *mut u16, comment: *mut u16,
        written: [u32; 2], size: u32, blob: *mut u8, persist: u32,
        count: u32, attrs: *mut c_void, alias: *mut u16, username: *mut u16,
    }
    const GENERIC: u32 = 1;
    const LOCAL_MACHINE: u32 = 2;
    #[link(name = "advapi32")]
    unsafe extern "system" {
        fn CredReadW(target: *const u16, kind: u32, flags: u32, out: *mut *mut Credential) -> i32;
        fn CredWriteW(value: *const Credential, flags: u32) -> i32;
        fn CredFree(value: *mut Credential);
    }
    pub fn access(origin: &str, save: Option<&str>) -> Result<Option<String>, ()> {
        let mut target: Vec<u16> = format!("9router.connect:{origin}\0").encode_utf16().collect();
        // CredWrite copies the input; CredRead allocates one block released by CredFree.
        unsafe {
            if let Some(password) = save {
                let mut value: Credential = std::mem::zeroed();
                value.kind = GENERIC;
                value.persist = LOCAL_MACHINE;
                value.target = target.as_mut_ptr();
                value.size = password.len().try_into().map_err(|_| ())?;
                value.blob = password.as_ptr().cast_mut();
                return (CredWriteW(&value, 0) != 0).then_some(None).ok_or(());
            }
            let mut value = ptr::null_mut();
            if CredReadW(target.as_ptr(), GENERIC, 0, &mut value) == 0 { return Ok(None); }
            let cred = &*value;
            let result = if cred.blob.is_null() { None } else {
                let bytes = std::slice::from_raw_parts(cred.blob, cred.size as usize);
                std::str::from_utf8(bytes).ok().map(str::to_owned)
            };
            CredFree(value);
            Ok(result)
        }
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
mod login_store {
    use std::{io::Write, process::{Command, Stdio}};
    pub fn access(origin: &str, save: Option<&str>) -> Result<Option<String>, ()> {
        let mut cmd = Command::new("/usr/bin/secret-tool");
        cmd.stderr(Stdio::null()).env_remove("NINE_ROUTER_PASSWORD");
        if save.is_some() {
            cmd.args(["store", "--label=9Router dashboard"]).stdin(Stdio::piped()).stdout(Stdio::null());
        } else {
            cmd.arg("lookup").stdin(Stdio::null()).stdout(Stdio::piped());
        }
        cmd.args(["service", "9router.connect", "origin", origin]);
        if let Some(password) = save {
            let mut child = cmd.spawn().map_err(|_| ())?;
            let sent = child.stdin.take().ok_or(())?.write_all(password.as_bytes());
            let status = child.wait().map_err(|_| ())?;
            return (sent.is_ok() && status.success()).then_some(None).ok_or(());
        }
        let output = cmd.output().map_err(|_| ())?;
        if !output.status.success() { return Ok(None); }
        String::from_utf8(output.stdout).map(Some).map_err(|_| ())
    }
}

async fn credentials(
    client: &Client,
    origin: &str,
    opts: &Options,
) -> Result<(String, Option<String>), &'static str> {
    if let Some(key) = &opts.api_key {
        return Ok((key.clone(), None));
    }
    let supplied = opts.password.clone().or_else(|| env::var("NINE_ROUTER_PASSWORD").ok());
    let (password, saved) = match supplied {
        Some(value) if !value.is_empty() => (value, false),
        Some(_) => (prompt_password()?, false),
        None => match login_store::access(origin, None) {
            Ok(Some(value)) if !value.is_empty() => {
                eprintln!("Using saved dashboard password for this server");
                (value, true)
            }
            result => {
                if result.is_err() { eprintln!("OS credential store unavailable; enter password manually"); }
                (prompt_password()?, false)
            }
        },
    };
    let name = opts.key_name.as_deref().unwrap_or("cli-9router");
    if name.is_empty() || name.len() > 64 || name.chars().any(char::is_control) {
        return Err("Invalid key name");
    }
    let login = send(
        client
            .post(format!("{origin}/api/auth/login"))
            .json(&json!({"password":password})),
    )
    .await?;
    match login.status().as_u16() {
        200 => {}
        401 if saved => return Err("Saved login rejected; use NINE_ROUTER_PASSWORD with --save to replace it"),
        401 => return Err("Login failed (401): Invalid password"),
        403 => {
            // Never echo server-controlled text to the terminal.
            const SAML: &str = "Password login is disabled. Use SAML SSO sign in.";
            const OIDC: &str = "Password login is disabled. Use OIDC sign in.";
            return Err(match read_json(login).await {
                Ok((_, data)) if data["error"] == SAML => {
                    "Login failed (403): Password login is disabled. Use SAML SSO sign in."
                }
                Ok((_, data)) if data["error"] == OIDC => {
                    "Login failed (403): Password login is disabled. Use OIDC sign in."
                }
                _ => "Login failed (403): Access denied",
            });
        }
        _ => return Err("Server rejected request"),
    }
    let (headers, body) = read_json(login).await?;
    if body["success"] != true {
        return Err("Login failed");
    }
    let cookie = headers
        .get_all(header::SET_COOKIE)
        .iter()
        .find_map(|h| {
            let token = h
                .to_str()
                .ok()?
                .split(';')
                .next()?
                .strip_prefix("auth_token=")?;
            (!token.is_empty() && !token.contains([',', ' ']))
                .then(|| format!("auth_token={token}"))
        })
        .ok_or("Missing session cookie")?;
    if opts.save && !saved {
        if password.is_empty() { return Err(STORE_ERROR); }
        login_store::access(origin, Some(&password)).map_err(|_| STORE_ERROR)?;
        eprintln!("Saved dashboard password in the OS credential store for this server");
    }
    let url = format!("{origin}/api/keys");
    let (_, data) = request(client.get(&url).header(header::COOKIE, &cookie), 200).await?;
    let keys = data["keys"].as_array().ok_or("Invalid key list")?;
    let entry = match keys
        .iter()
        .find(|k| k["isActive"] != false && k["name"] == name)
    {
        Some(k) if unexpired_key(k) && k["limitStatus"]["blocked"] != true => {
            if k["key"].as_str().is_some_and(valid_key) {
                k.clone()
            } else {
                let gateway = Url::parse(origin).map_err(|_| "Invalid gateway")?;
                if !matches!(gateway.host_str(), Some("127.0.0.1" | "localhost" | "[::1]")) {
                    return Err("Remote key is hidden. Use --api-key or choose a new --key-name");
                }
                let id = k["id"].as_str().filter(|s| !s.is_empty()).ok_or("Missing key ID")?;
                request(client.post(format!("{origin}/api/cli-tools/copy-key"))
                    .header(header::ORIGIN, origin).header("sec-fetch-site", "same-origin")
                    .header(header::COOKIE, &cookie).json(&json!({"apiKeyId":id})), 200).await?.1
            }
        },
        Some(_) => return Err("Named API key blocked, expired or expiry cannot be verified"),
        None => {
            request(
                client
                    .post(&url)
                    .header(header::ORIGIN, origin)
                    .header("sec-fetch-site", "same-origin")
                    .header(header::COOKIE, &cookie)
                    .json(&json!({"name":name})),
                201,
            )
            .await?
            .1
        }
    };
    Ok((
        entry["key"].as_str().ok_or("Missing API key")?.to_owned(),
        Some(cookie),
    ))
}

fn valid_key(value: &str) -> bool {
    !value.is_empty()
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-._~+/=".contains(&b))
}

fn valid_model(m: &str) -> bool {
    !m.chars().any(char::is_control)
        && !matches!(m, "__proto__" | "constructor" | "prototype")
        && !m.contains("{env:")
        && !m.contains("{file:")
}

impl super::Terminal<'_> {
    async fn setup_model(&mut self, name: &str, default: Option<&str>) -> io::Result<Option<String>> {
        let Some(model) = self.select_model(name, default).await? else {
            return Ok(None);
        };
        if !valid_model(&model) || model.contains("://") {
            return Err(io::Error::other(Issue::UnsafeModel.diagnostic()));
        }
        Ok(Some(model))
    }

    fn active_tool_key_id(data: &Value) -> io::Result<String> {
        let keys = data["keys"].as_array().ok_or_else(|| io::Error::other("Invalid key list"))?;
        keys.iter()
            .find(|k| k["isActive"] == true && unexpired_key(k) && k["limitStatus"]["blocked"] != true
                && (k["kind"].is_null() || k["kind"] == "llm"))
            .ok_or_else(|| io::Error::other("Create an active key in API Keys first"))?["id"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned)
            .ok_or_else(|| io::Error::other("Invalid API key"))
    }

    pub(super) async fn configure_agent(&mut self, source: &str, before: &Value, reset: bool) -> io::Result<()> {
        let bulk = source == Self::PROFILES;
        let claw = source == Self::OPENCLAW;
        let profile = before["profile"]["name"].as_str();
        let title = if claw {
            "OpenClaw".to_owned()
        } else if bulk && !reset {
            println!("Keep existing models; select a fallback for profiles without a model.");
            "Hermes (all profiles)".to_owned()
        } else if let Some(name) = profile.filter(|n| source == format!("{}?profile={n}", Self::HERMES)) {
            format!("Hermes ({})", Self::profile_label(name))
        } else {
            return Err(io::Error::other("Invalid profile"));
        };
        let addr = self.listener;
        if !addr.ip().is_loopback() || addr.port() == 0 || !self.hidden_input_available() {
            println!("Use a direct loopback listener and secure terminal, or configure in the local Dashboard.");
            return Ok(());
        }
        let auth = self.tool_status("/api/auth/status").await;
        if !matches!(auth["authMode"].as_str(), Some("password" | "both"))
            || auth["hasPassword"] != true || auth["requireLogin"] != true
        {
            println!("Use the configured sign-in method at {}.", self.dashboard_url());
            return Ok(());
        }
        let origin = format!("http://{addr}");
        let mut body = if bulk { json!({"applyToAll":true}) } else if claw { json!({}) } else { json!({"profile":profile}) };
        let (question, action) = if reset {
            (format!("Remove 9Router model settings from {title}?"), "RESET")
        } else {
            let default = claw.then_some("cc/claude-sonnet-4-5-20250929");
            let Some(model) = self.setup_model(&title, default).await? else { return Ok(()) };
            if model.trim().is_empty() { return Ok(()) }
            println!("Model: {}. This may replace existing settings and credentials.", super::model_label(&model));
            body["model"] = json!(model);
            body["baseUrl"] = json!(format!("{origin}/v1"));
            (format!("Configure {title} for {origin}/v1 and store the first active API key?"), "APPLY")
        };
        let Some(password) = self.hidden_line("Dashboard password").await? else { return Ok(()) };
        if !self.confirm_action(&question, action).await? { return Ok(()) }
        let Some(cookie) = self.password_session(password).await? else { return Ok(()) };
        if !reset {
            let keys = Self::session_request(self.app, &cookie, "GET", super::KEYS, None).await
                .ok_or_else(|| io::Error::other("Cannot load API keys"))?;
            body["apiKeyId"] = json!(Self::active_tool_key_id(&keys)?);
        }
        if &self.tool_status(source).await != before {
            println!("Settings changed or unavailable. Review before retrying.");
            return Ok(());
        }
        // The API must verify the actual loopback peer and dashboard session.
        let client = Client::builder().no_proxy().redirect(redirect::Policy::none())
            .retry(reqwest::retry::never()).timeout(Duration::from_secs(30)).build()
            .map_err(|_| io::Error::other("Cannot prepare local client"))?;
        let path = if claw { Self::OPENCLAW } else { Self::HERMES };
        let url = format!("{origin}{path}");
        let req = if reset { client.delete(url) } else { client.post(url) };
        let req = req.header(header::ORIGIN, origin).header(header::COOKIE, cookie).json(&body);
        let Ok((_, result)) = request(req, 200).await else {
            println!("Cannot confirm changes to {title}. Check local settings before retrying.");
            return Ok(());
        };
        if let Some(rows) = result["results"].as_array().filter(|_| bulk && result["bulk"] == true) {
            let mut updated = 0;
            for row in rows {
                let display = Self::profile_label(row["profile"].as_str().unwrap_or_default());
                match row["status"].as_str() {
                    Some("updated") => updated += 1,
                    Some("skipped") => println!("{display}: skipped"),
                    _ => println!("{display}: failed"),
                }
            }
            println!("Hermes: updated {updated} of {} profiles.", rows.len());
        } else if !bulk && result["success"] == true && (claw || result["profile"].as_str()
            .or_else(|| result["profile"]["name"].as_str()) == profile)
        {
            println!("{title}: settings {}.", if reset { "reset" } else { "updated" });
        } else {
            println!("Cannot confirm changes to {title}. Check local settings before retrying.");
        }
        Ok(())
    }

    pub(super) async fn tools(&mut self, addr: std::net::SocketAddr) -> io::Result<()> {
        let tools = selection("all").map_err(io::Error::other)?;
        let mut names = vec!["Back"];
        for (id, _, _) in &tools {
            let tool = TOOLS
                .iter()
                .find(|t| t.0 == *id)
                .ok_or_else(|| io::Error::other("Unknown tool"))?;
            names.push(tool.1);
        }
        let claw = names.len() + 1;
        names.extend(["OpenClaw", "Hermes"]);
        loop {
            let selected = self.select("🔧 CLI Tools", &names).await?;
            if selected == claw {
                self.openclaw_status().await?;
                continue;
            }
            if selected == claw + 1 {
                self.hermes_status().await?;
                continue;
            }
            if selected < 2 {
                return Ok(());
            }
            let (id, target, files) = &tools[selected - 2];
            let name = names[selected - 1];
            if *target == Target::Codex && !CodexConfig::SUPPORTED {
                eprintln!("Codex configuration is unsupported on this platform");
                continue;
            }
            let mut actions = vec!["Back", "Show Status", "Quick Setup", "Reset to Default"];
            let common = actions.len();
            if *target == Target::Claude {
                actions.extend(CLAUDE_ACTIONS.map(|(label, _)| label));
            }
            loop {
                let action = self.select(name, &actions).await?;
                let tier = action.checked_sub(common + 1).and_then(|i| CLAUDE_ACTIONS.get(i));
                let reset = match action {
                    2 => {
                        let mut status = json!({});
                        if let Err(error) = super::show::inspect(id, files, &mut status) {
                            eprintln!("{name}: {error}");
                            continue;
                        }
                        let state = if status["configured"] != true {
                            "Not configured"
                        } else if status["active"] == false {
                            "Configured but inactive"
                        } else {
                            "Configuration present"
                        };
                        println!("{name}: {state}");
                        continue;
                    }
                    3 => false,
                    4 => true,
                    _ if *target == Target::Claude && tier.is_some() => false,
                    _ => break,
                };
                for file in files {
                    println!("{file:?}");
                }
                if reset {
                    describe_reset(*target);
                } else if let Some((label, _)) = tier {
                    println!("Set the {label} model and preserve other tiers. First backup: .bak-9router");
                } else if *target == Target::Codex {
                    println!("{CODEX_NOTICE}");
                } else if *target == Target::Omp {
                    println!("Only providers.9router in models.yml will change. First backup: .bak-9router");
                } else {
                    println!(
                        "This may overwrite or remove models and shared credentials, including non-9router values. First backup: .bak-9router"
                    );
                }
                let origin = format!("http://{addr}");
                let key;
                let model;
                let mut opencode_extra = Vec::new();
                let mut explorer = None;
                let mut initialize_tier = false;
                let mut remove_key = None;
                let mut remove_model = None;
                let choice = if reset {
                    if self.read_prompt("Type RESET to remove settings:", true).await? != "RESET" {
                        continue;
                    }
                    if matches!(*target, Target::Claude | Target::Kilo | Target::ClineState) {
                        if !self.hidden_input_available() { continue; }
                        remove_key = self.hidden_line("Current 9Router API key").await?;
                        if !remove_key.as_deref().is_some_and(valid_key) { continue; }
                        if *target != Target::Claude {
                            let value = self.read_prompt("Current model:", true).await?;
                            if value.is_empty() || !valid_model(&value) { continue; }
                            remove_model = Some(value);
                        }
                    }
                    None
                } else {
                    if !addr.ip().is_loopback() {
                        return Err(io::Error::other("Quick Setup requires a loopback endpoint"));
                    }
                    let tiers = if let Some(&(label, field)) = tier {
                        let current = self.tool_status("/api/cli-tools/claude-settings").await;
                        if !current.is_object() {
                            eprintln!("Claude settings unavailable; no changes made.");
                            continue;
                        }
                        let env = &current["settings"]["env"];
                        let Some(selected) = self.setup_model(label, env[field].as_str()).await? else {
                            continue;
                        };
                        if selected.trim().is_empty() {
                            continue;
                        }
                        let latest = self.tool_status("/api/cli-tools/claude-settings").await;
                        let latest_env = &latest["settings"]["env"];
                        if !latest.is_object() || latest_env[field] != env[field]
                            || latest_env["ANTHROPIC_BASE_URL"] != env["ANTHROPIC_BASE_URL"]
                        {
                            eprintln!("Claude settings changed or unavailable; no changes made.");
                            continue;
                        }
                        let base = &latest_env["ANTHROPIC_BASE_URL"];
                        initialize_tier = base.is_null() || base == "";
                        model = selected;
                        TIERS.map(|key| (key == field).then_some(model.as_str()))
                    } else if *target == Target::Claude {
                        model = String::new();
                        println!("Set Sonnet, Opus and Haiku defaults and API timeout; preserve Fable.");
                        [None, Some("cc/claude-opus-4-5-20251101"), Some("cc/claude-sonnet-5-5"), Some("cc/claude-haiku-4-5-20251001")]
                    } else if *target == Target::Omp {
                        model = String::new();
                        println!("OMP will use proxy discovery. Check /model for available models.");
                        [None; 4]
                    } else {
                        let default = match target {
                            Target::Codex => Some("cx/claude-sonnet-4-5-20250929"),
                            Target::Droid => Some("cc/claude-sonnet-4-5-20250929"),
                            _ => None,
                        };
                        let Some(selected) = self.setup_model(name, default).await? else {
                            continue;
                        };
                        model = selected;
                        if *target == Target::Opencode {
                            while self.select("Add another OpenCode model?", &["No", "Yes"]).await? == 2 {
                                let title = format!("Additional OpenCode #{}", opencode_extra.len() + 2);
                                let Some(next) = self.setup_model(&title, None).await? else {
                                    break;
                                };
                                if next != model && !opencode_extra.contains(&next) {
                                    opencode_extra.push(next);
                                }
                            }
                            if self.select("Use a different explorer model?", &["No", "Yes"]).await? == 2 {
                                explorer = self.setup_model("Explorer", Some(&model)).await?;
                            }
                        }
                        if *target == Target::Codex && !CodexConfig::valid(&model) {
                            return Err(io::Error::other(Issue::UnsafeModel.diagnostic()));
                        }
                        [None; 4]
                    };
                    if initialize_tier {
                        println!("First setup will also set the API timeout and requires an unused destination.");
                    }
                    if tier.is_none() || initialize_tier {
                        println!(
                            "Use {origin}/v1 and store the first active API key in local configuration."
                        );
                    }
                    if self.read_prompt("Type APPLY to configure:", true).await? != "APPLY" {
                        continue;
                    }
                    let settings_only = tier.is_some() && !initialize_tier;
                    key = if settings_only {
                        self.request("GET", super::SETTINGS, Value::Null).await?;
                        String::new()
                    } else {
                        if !addr.ip().is_loopback() || !self.listener.ip().is_loopback() || self.listener.port() == 0 || !self.hidden_input_available() {
                            println!("Use a secure local terminal and a loopback listener.");
                            continue;
                        }
                        let Some(password) = self.hidden_line("Dashboard password").await? else { continue; };
                        let Some(cookie) = self.password_session(password).await? else { continue; };
                        let keys = Self::session_request(self.app, &cookie, "GET", super::KEYS, None).await
                            .ok_or_else(|| io::Error::other("Cannot load API keys"))?;
                        let selected = Self::active_tool_key_id(&keys)?;
                        let local = format!("http://{}", self.listener);
                        let client = Client::builder().no_proxy().redirect(redirect::Policy::none())
                            .retry(reqwest::retry::never()).timeout(Duration::from_secs(15)).build()
                            .map_err(io::Error::other)?;
                        let (_, result) = request(client.post(format!("{local}/api/cli-tools/copy-key"))
                            .header(header::ORIGIN, local).header(header::COOKIE, cookie)
                            .json(&json!({"apiKeyId":selected})), 200).await.map_err(io::Error::other)?;
                        result["key"].as_str().filter(|k| valid_key(k)).ok_or_else(|| io::Error::other("Key unavailable"))?.to_owned()
                    };
                    Some(Choice {
                        origin: &origin,
                        endpoint: format!("{origin}/v1"),
                        model: &model,
                        opencode_extra: &opencode_extra,
                        explorer: explorer.as_deref(),
                        tiers,
                        tier_only: tier.is_some(),
                        quick_setup: *target == Target::Claude && (tier.is_none() || initialize_tier),
                        key: &key,
                    })
                };
                match configure(*target, files, choice.as_ref(), remove_key.as_deref(), remove_model.as_deref(), reset.then_some(origin.as_str())) {
                    Ok(true) => println!("{name}: updated"),
                    Ok(false) => println!("{name}: unchanged"),
                    Err(err) => eprintln!("{name}: {}", err.diagnostic()),
                }
            }
        }
    }
}

async fn execute(mut opts: Options) -> Result<i32, &'static str> {
    if !opts.yes && (!io::stdin().is_terminal() || !io::stderr().is_terminal()) {
        return Err("Interactive confirmation required; use --yes with explicit --tools for automation");
    }
    if opts.yes && opts.api_key.is_none() && !opts.reset {
        let password = opts.password.take().or_else(|| env::var("NINE_ROUTER_PASSWORD").ok())
            .filter(|s| !s.is_empty()).ok_or("Supply --api-key or NINE_ROUTER_PASSWORD with --yes")?;
        opts.password = Some(password);
    }
    if opts.print_env && !io::stdout().is_terminal() {
        return Err("--print-env requires an interactive output terminal");
    }
    let raw = match &opts.tools {
        Some(raw) => raw.clone(),
        None => prompt_tools()?,
    };
    let tools = selection(&raw)?;
    let has_codex = tools.iter().any(|t| t.1 == Target::Codex);
    if has_codex && !CodexConfig::SUPPORTED {
        return Err("Codex configuration is unsupported on this platform");
    }
    let reset_origin = if opts.reset && let Some(raw) = opts.server_url.as_deref() {
        let url = Url::parse(raw).map_err(|_| "Use a full gateway URL for reset")?;
        let origin = url.origin().ascii_serialization();
        // Reset compares the exact saved origin locally; it never contacts the gateway.
        if !matches!(url.scheme(), "http" | "https") || url.host().is_none()
            || !managed_endpoint(Some(raw), Some(&origin)) || url.port() == Some(0)
        { return Err("Reset requires an exact HTTP(S) gateway origin, optionally followed by /v1"); }
        eprintln!("Reset gateway for Claude, Kilo and Cline: {origin}");
        Some(origin)
    } else { None };
    let mut origin = String::new();
    if !opts.reset {
        let input = opts
            .server_url
            .as_deref()
            .ok_or("Server URL required")?
            .trim();
        let raw = if input.contains("://") {
            input.to_owned()
        } else {
            format!("http://{input}")
        };
        let url = Url::parse(&raw).map_err(|_| Issue::InvalidOrigin.diagnostic())?;
        if !matches!(url.scheme(), "http" | "https")
            || !url.username().is_empty()
            || url.password().is_some()
            || url.host().is_none()
            || url.port() == Some(0)
        {
            return Err("Invalid server URL");
        }
        if opts.yes && (url.query().is_some() || url.fragment().is_some()
            || !matches!(url.path(), "/" | "/v1" | "/v1/")
            || (url.scheme() == "http" && !matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))))
        { return Err("Automation requires an HTTPS origin or local loopback URL"); }
        origin = url.origin().ascii_serialization();
        eprintln!("Server: {origin}");
        if opts.save { eprintln!("Save the verified password for this server in the OS credential store."); }
        if opts.print_env { eprintln!("Warning: --print-env will reveal the full API key on this terminal."); }
        if url.scheme() == "http" {
            eprintln!("Warning: HTTP sends credentials unencrypted");
        }
        if opts.api_key.is_none() {
            eprintln!("Dashboard login will reuse or create a named server API key");
        }
    }
    for (id, target, files) in &tools {
        if opts.reset {
            eprintln!("{id} reset:");
            describe_reset(*target);
        }
        for path in files {
            eprintln!("{id}: {path:?}");
        }
    }
    if !opts.reset {
        if has_codex {
            eprintln!("{CODEX_NOTICE}");
        }
        if tools.iter().all(|t| t.1 == Target::Omp) {
            eprintln!("Replace only providers.9router in models.yml. First backup: .bak-9router");
        } else if tools.iter().any(|t| t.1 != Target::Codex) {
            eprintln!(
                "Replace selected provider settings, models and shared credentials (including non-9router values). First backup outside Codex: .bak-9router"
            );
        }
    }
    if !opts.yes && prompt("Type yes to confirm:")? != "yes" {
        return Err("Cancelled");
    }
    if opts.reset && tools.iter().any(|t| matches!(t.1, Target::Claude | Target::Kilo | Target::ClineState)) {
        if opts.api_key.is_none() {
            if opts.yes { return Err("Supply --api-key to confirm reset ownership"); }
            opts.api_key = Some(prompt_hidden("Current 9Router API key (hidden):")?);
        }
        if !opts.api_key.as_deref().is_some_and(valid_key) { return Err("Invalid API key"); }
        if tools.iter().any(|t| matches!(t.1, Target::Kilo | Target::ClineState)) {
            if opts.model.is_none() && !opts.yes { opts.model = Some(prompt("Current model:")?); }
            if !opts.model.as_deref().is_some_and(|m| !m.is_empty() && valid_model(m)) { return Err("Invalid model"); }
        }
    }
    let mut key = String::new();
    let mut settings = std::collections::HashMap::new();
    let mut listed = None;
    if !opts.reset {
        let client = Client::builder()
            .no_proxy()
            .redirect(redirect::Policy::none())
            .retry(reqwest::retry::never())
            .timeout(Duration::from_secs(20))
            .build()
            .map_err(|_| "Cannot initialize client")?;
        let (value, cookie) = credentials(&client, &origin, &opts).await?;
        if !valid_key(&value) {
            return Err("Invalid API key");
        }
        key = value;
        if let Some(cookie) = cookie {
            let fallback = tools.iter().any(|t| !matches!(t.1, Target::Claude | Target::Omp | Target::Opencode))
                && !tools.iter().any(|t| t.1 == Target::Opencode);
            for id in tools.iter().map(|t| t.0).chain(fallback.then_some("opencode")) {
                if matches!(id, "kilo" | "omp") {
                    continue;
                }
                let req = client
                    .get(format!("{origin}/api/cli-tools/{id}-settings"))
                    .header(header::COOKIE, &cookie);
                if let Ok((_, body)) = request(req, 200).await {
                    if id == "codex" {
                        let model = match body["codex"].get("activeModel") {
                            Some(_) => server_model(Target::Codex, &body).map(str::to_owned),
                            None => body["config"].as_str().and_then(|raw| {
                                let cfg = raw.parse::<toml::Table>().ok()?;
                                if cfg.get("model_provider")?.as_str()? != ROUTER {
                                    return None;
                                }
                                let model = cfg.get("model")?.as_str()?;
                                CodexConfig::valid(model).then(|| model.to_owned())
                            }),
                        };
                        drop(body);
                        if let Some(model) = model.filter(|m| valid_model(m)) {
                            settings.insert(id, json!({"codex": {"activeModel": model}}));
                        }
                        continue;
                    }
                    settings.insert(id, body);
                }
            }
        } else {
            eprintln!("API key supplied: server model settings require dashboard login; use model flags.");
        }
        let res = send(client.get(format!("{origin}/v1/models")).bearer_auth(&key)).await?;
        match res.status().as_u16() {
            401 => return Err("API key rejected by server (/v1/models returned 401)"),
            200 => {
                let (_, models) = read_json(res).await?;
                listed = Some(models["data"].as_array().ok_or("Invalid model list")?.clone());
            }
            status => eprintln!("Warning: /v1/models returned {status}; skipping model check"),
        }
    }
    let shared = settings
        .get("opencode")
        .and_then(|v| server_model(Target::Opencode, v));
    let flags = [&opts.fable, &opts.opus, &opts.sonnet, &opts.haiku];
    let tiers: [Option<&str>; 4] = std::array::from_fn(|i| {
        flags[i].as_deref().filter(|m| !m.is_empty()).or_else(|| {
            settings.get("claude")?["settings"]["env"][TIERS[i]]
                .as_str()
                .filter(|s| !s.is_empty())
        })
    });
    let mut code = 0;
    let mut updated = Vec::new();
    let mut undo = Vec::new();
    let mut checked = std::collections::HashSet::new();
    for (id, target, files) in tools {
        let mut choice = None;
        if !opts.reset {
            let model = if target == Target::Claude {
                for (tier, value) in ["fable", "opus", "sonnet", "haiku"].into_iter().zip(tiers) {
                    if value.is_none() {
                        eprintln!("Claude {tier}: unset; Claude Code default applies (override with --{tier} <model>)");
                    }
                }
                Some("")
            } else if target == Target::Omp {
                Some("")
            } else {
                opts.model
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .or_else(|| settings.get(id).and_then(|v| server_model(target, v)))
                    .or_else(|| {
                        let fallback = shared?;
                        eprintln!("{id}: no own model on server; using OpenCode model (override with --model <model>)");
                        Some(fallback)
                    })
            };
            let Some(model) = model else {
                eprintln!("{id}: skipped, pass --model");
                code = 1;
                continue;
            };
            let models = if target == Target::Claude {
                tiers
            } else if target == Target::Omp {
                [None; 4]
            } else {
                [Some(model), None, None, None]
            };
            if models.iter().flatten().any(|m| !valid_model(m)) {
                eprintln!("{id}: {}", Issue::UnsafeModel.diagnostic());
                code = 1;
                continue;
            }
            if let Some(list) = &listed {
                for (i, m) in models.into_iter().enumerate() {
                    let Some(m) = m else { continue };
                    if target != Target::Claude && !checked.insert(m) {
                        continue;
                    }
                    let base = m.strip_suffix("[1m]").unwrap_or(m);
                    if !list.iter().any(|v| v["id"] == base) {
                        let flag = if target == Target::Claude {
                            ["fable", "opus", "sonnet", "haiku"][i]
                        } else {
                            "model"
                        };
                        eprintln!("{id}: model not listed by server; override with --{flag} <model>");
                    }
                }
            }
            choice = Some(Choice {
                origin: &origin,
                endpoint: format!("{origin}/v1"),
                model,
                opencode_extra: &[],
                explorer: None,
                tiers,
                tier_only: false,
                quick_setup: false,
                key: &key,
            });
        }
        let reset_model = opts.model.as_deref().filter(|m| !m.is_empty() && valid_model(m));
        match configure(target, &files, choice.as_ref(), opts.api_key.as_deref(), reset_model, reset_origin.as_deref()) {
            Ok(true) => {
                updated.push(id);
                if let Some(applied) = &choice {
                    let mut command = String::from("9router connect");
                    if matches!(target, Target::Claude | Target::Kilo | Target::ClineState) {
                        if origin.bytes().all(|b| b.is_ascii_alphanumeric() || b":/.-_[]".contains(&b)) {
                            command.push_str(&format!(" \"{origin}\""));
                        } else {
                            println!("{id}: updated");
                            eprintln!("{id}: run 9router connect with the exact gateway origin as a shell-escaped argument followed by --reset --tools {id}. Enter the original model if prompted.");
                            continue;
                        }
                    }
                    command.push_str(&format!(" --reset --tools {id}"));
                    if matches!(target, Target::Kilo | Target::ClineState) {
                        let model = applied.model;
                        if !model.is_empty() && !model.contains(key.as_str()) && model.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-/:[]".contains(&b)) {
                            command.push_str(&format!(" --model=\"{model}\""));
                        } else {
                            eprintln!("{id}: enter the configured model at the reset prompt.");
                        }
                    }
                    undo.push(command);
                }
                println!("{id}: updated");
            }
            Ok(false) => println!("{id}: unchanged"),
            Err(err) => {
                eprintln!("{id}: {}", err.diagnostic());
                code = 1;
            }
        }
    }
    if !opts.reset {
        println!("   Base URL: {origin}/v1");
    }
    if !updated.is_empty() {
        if !opts.reset && updated.contains(&"omp") {
            println!("omp: proxy discovery configured. Check /model for available models.");
        }
        println!("Restart the tools to apply.");
        if !opts.reset {
            println!("Remove 9Router settings (not a full backup restore):");
            if updated.iter().any(|id| matches!(*id, "claude" | "kilo" | "cline")) {
                println!("Claude, Kilo and Cline require the original API key at the hidden prompt. Reset does not contact the server.");
            }
            for command in undo { println!("   {command}"); }
        }
    }
    if opts.print_env && !opts.reset {
        println!("\nOpenAI-compatible CLIs:");
        println!("   OPENAI_BASE_URL={origin}/v1");
        println!("   OPENAI_API_KEY={key}");
    }
    Ok(code)
}

#[tokio::main(flavor = "current_thread")]
pub async fn run() -> i32 {
    let opts = match Options::try_parse_from(env::args_os().skip(1)) {
        Ok(opts) => opts,
        Err(_) => {
            eprintln!("Invalid connect arguments. See 9router connect --help");
            return 1;
        }
    };
    let missing_url = !opts.reset && opts.server_url.as_deref().is_none_or(str::is_empty);
    if opts.help > 0 || missing_url {
        use clap::CommandFactory;
        if Options::command().print_help().is_err() {
            eprintln!("Cannot display connect help");
            return 1;
        }
        return if opts.help > 0 { 0 } else { 1 };
    }
    match execute(opts).await {
        Ok(code) => code,
        Err(msg) => {
            eprintln!("{msg}");
            if msg == "Cancelled" { 130 } else { 1 }
        }
    }
}
