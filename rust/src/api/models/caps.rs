use crate::open_sse::providers::Caps;
use serde_json::{Value, json};

// Dashboard projection: vision, search, reasoning, context window, output limit.
#[derive(Clone, Copy)]
struct Profile(bool, bool, bool, u32, u32);

const DEFAULT: Profile = Profile(false, false, false, 200000, 64000);

pub(super) fn declaration(row: &Value) -> Option<(&str, &str, &Value)> {
    let flags = &row["caps"];
    // Only checked boxes opt in; false still applies to the custom row itself.
    if !flags.as_object()?.values().any(|flag| flag == true) {
        return None;
    }
    Some((super::text(&row["providerAlias"])?, super::text(&row["id"])?, flags))
}

fn project(Profile(vision, search, reasoning, context, output): Profile) -> Value {
    json!({"vision":vision,"search":search,"reasoning":reasoning,"contextWindow":context,"maxOutput":output})
}

pub(super) fn infer(provider: &str, id: &str) -> Value {
    resolve(provider, id).0
}

type Metadata = (Option<&'static str>, Option<(u32, u32)>, &'static [(&'static str, bool)]);

pub(super) fn is_buddy(provider: &str) -> bool {
    matches!(provider, "codebuddy-cn" | "codebuddy-intl" | "cbcn" | "cbai")
}

fn buddy_id<'a>(provider: &str, id: &'a str) -> Option<&'a str> {
    if !is_buddy(provider) {
        return None;
    }
    let base = id.rsplit('/').next()?.trim();
    let key = base.strip_suffix(')').and_then(|s| s.rsplit_once('('))
        .filter(|(_, effort)| !effort.is_empty() && !effort.contains(')'))
        .map_or(base, |(name, _)| name.trim_end());
    Some(key)
}

fn codebuddy(provider: &str, id: &str) -> Option<&'static Caps> {
    let key = buddy_id(provider, id)?;
    // Shared model aliases must not mask a regional override.
    if provider_entry(provider, id).is_some() {
        return None;
    }
    Caps::codebuddy(key)
}

#[derive(Default)]
pub(super) struct BuddyCatalog {
    cn: BuddyIndex,
    intl: BuddyIndex,
}

#[derive(Default)]
struct BuddyIndex {
    entries: std::collections::HashMap<String, BuddyEntry>,
    aliases: std::collections::HashMap<String, String>,
}

pub(super) struct BuddyEntry {
    pub(super) caps: Value,
    levels: Vec<String>,
}

impl BuddyEntry {
    pub(super) fn levels(&self, provider: &str, id: &str, caps: &Value) -> Vec<&str> {
        if caps["reasoning"] != true {
            return Vec::new();
        }
        let mut levels = if self.levels.is_empty() {
            crate::ModelOps::declared_thinking_levels(provider, id, caps)
        } else {
            self.levels.iter().map(String::as_str).collect()
        };
        if self.caps["thinkingCanDisable"] == false {
            levels.retain(|level| *level != "none");
        }
        levels
    }
}

impl BuddyCatalog {
    pub(super) async fn load(pool: &sqlx::SqlitePool) -> Self {
        let mut catalog = Self::default();
        // Only consume published provider snapshots, never connection-specific data.
        let rows = sqlx::query_as::<_, (String, String)>(
            "SELECT key,value FROM kv WHERE scope='providerModels' AND key IN ('codebuddy-cn','codebuddy-intl')",
        ).fetch_all(pool).await;
        let Ok(rows) = rows else { return catalog };
        for (provider, raw) in rows {
            let Ok(snapshot) = serde_json::from_str::<Value>(&raw) else { continue };
            if snapshot["provider"] != provider
                || !snapshot["syncedAt"].as_i64().is_some_and(|t| t > 0 && t <= chrono::Utc::now().timestamp_millis())
            {
                continue;
            }
            let index = if provider == "codebuddy-cn" { &mut catalog.cn } else { &mut catalog.intl };
            let published: std::collections::HashSet<_> = snapshot["models"].as_array().into_iter()
                .flatten().filter_map(|row| super::text(&row["id"])).collect();
            for entry in snapshot["metadata"].as_array().into_iter().flatten() {
                let Some(id) = super::text(&entry["id"]).filter(|id| published.contains(*id)) else { continue };
                let c = &entry["caps"];
                let (Some(vision), Some(reasoning), Some(disable), Some(context), Some(output)) = (
                    c["vision"].as_bool(), c["reasoning"].as_bool(), c.get("thinkingCanDisable").map_or(Some(true), Value::as_bool),
                    c["contextWindow"].as_u64().filter(|n| *n > 0), c["maxOutput"].as_u64().filter(|n| *n > 0),
                ) else { continue };
                if c.get("tools").is_some_and(|tools| tools != true) { continue; }
                let levels = entry["thinkingLevels"].as_array().into_iter().flatten()
                    .filter_map(Value::as_str)
                    .filter(|level| !level.trim().is_empty())
                    .map(str::to_owned)
                    .collect();
                let caps = json!({
                    "vision":vision,"reasoning":reasoning,"tools":true,"search":false,
                    "contextWindow":context,"maxOutput":output,"thinkingCanDisable":disable,
                    "thinkingFormat":reasoning.then_some("openai"),"thinkingRange":null,
                    "thinkingEffortSupported":false,"pdf":false,"videoInput":false,
                    "audioInput":false,"imageOutput":false,"audioOutput":false
                });
                index.entries.insert(id.to_owned(), BuddyEntry { caps, levels });
                index.aliases.insert(id.to_owned(), id.to_owned());
                for alias in entry["aliases"].as_array().into_iter().flatten().filter_map(super::text) {
                    index.aliases.insert(alias.to_owned(), id.to_owned());
                }
            }
            for (alias, target) in [("hy4", "hy4std"), ("hy4-flash", "hy4flash"), ("hy4-preview", "hy4-preview-x")] {
                if index.entries.contains_key(target) {
                    index.aliases.insert(alias.to_owned(), target.to_owned());
                }
            }
        }
        catalog
    }

    pub(super) fn get(&self, provider: &str, id: &str) -> Option<&BuddyEntry> {
        let key = buddy_id(provider, id)?;
        let index = match provider {
            "codebuddy-intl" | "cbai" if !self.intl.entries.is_empty() => &self.intl,
            _ => &self.cn,
        };
        index.entries.get(index.aliases.get(key)?)
    }
}

// Node's dashboard route (`src/app/api/models/route.js`) calls
// `getThinkingLevels(m.provider, m.model)` with the raw PROVIDER_MODELS alias — unlike
// the canonicalizing `declared_thinking_levels` shared with /v1/models, Node's
// getThinkingLevels only renormalizes "ag" -> "antigravity" and CodeBuddy aliases, so
// e.g. "cx" never becomes "codex" and never sees codex-only PATTERN_THINKING/options
// overrides. Mirror that exactly for non-CodeBuddy providers instead of reusing the
// canonicalizing helper (which stays correct, unmodified, for /v1/models and CodeBuddy).
const KNOWN_LEVELS: &[&str] = &[
    "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "thinking",
];

fn known_level(level: &str) -> Option<&'static str> {
    KNOWN_LEVELS.iter().copied().find(|&known| known == level)
}

// Case-insensitive glob match (same semantics as open-sse/providers/pricing.js matchPattern).
fn glob_ci(pattern: &str, text: &str) -> bool {
    let text = text.to_ascii_lowercase();
    let mut rest = text.as_str();
    let mut anchored = true;
    let mut parts = pattern.split('*').peekable();
    while let Some(part) = parts.next() {
        let part = part.to_ascii_lowercase();
        if part.is_empty() {
            anchored = false;
            continue;
        }
        if parts.peek().is_none() {
            return if anchored { rest == part } else { rest.ends_with(part.as_str()) };
        }
        let Some(index) = rest.find(part.as_str()) else { return false };
        if anchored && index != 0 {
            return false;
        }
        rest = &rest[index + part.len()..];
        anchored = false;
    }
    true
}

pub(super) fn dashboard_thinking_levels(alias: &str, id: &str, caps: &Value) -> Vec<&'static str> {
    if caps["reasoning"] != true {
        return Vec::new();
    }
    let scope = match alias {
        "ag" => "antigravity",
        "cbcn" => "codebuddy-cn",
        "cbai" => "codebuddy-intl",
        other => other,
    };
    let hit = crate::open_sse::providers::Provider::THINKING_PATTERNS.iter().find(
        |&&(provider, pattern, _)| {
            (provider.is_empty()
                || provider == scope
                || (provider == "codebuddy-cn" && scope == "codebuddy-intl")
                || (provider == "codebuddy-intl" && scope == "codebuddy-cn"))
                && glob_ci(pattern, id)
        },
    );
    let mut levels: Vec<&'static str> = if let Some(list) = caps["thinkingLevels"].as_array() {
        list.iter().filter_map(Value::as_str).filter_map(known_level).collect()
    } else if let Some(&(_, _, levels)) = hit {
        levels.to_vec()
    } else {
        let format = caps["thinkingFormat"].as_str();
        format
            .and_then(|f| {
                crate::open_sse::providers::Provider::THINKING_FORMATS
                    .iter()
                    .find(|&&(key, _)| key == f)
            })
            .map_or(crate::open_sse::providers::Provider::THINKING_DEFAULT, |&(_, levels)| {
                levels
            })
            .to_vec()
    };
    if caps["thinkingCanDisable"] == false {
        levels.retain(|&level| level != crate::open_sse::providers::Provider::THINKING_DISABLED);
    }
    levels
}

pub(super) fn public(provider: &str, id: &str) -> Value {
    if let Some(caps) = codebuddy(provider, id) {
        let mut out = json!(caps);
        out["thinkingFormat"] = json!("openai");
        out["thinkingRange"] = Value::Null;
        out["thinkingEffortSupported"] = false.into();
        return out;
    }
    let (mut out, metadata, entry) = resolve(provider, id);
    for key in [
        "pdf",
        "audioInput",
        "videoInput",
        "imageOutput",
        "audioOutput",
        "thinkingEffortSupported",
    ] {
        out[key] = false.into();
    }
    out["tools"] = true.into();
    out["thinkingCanDisable"] = true.into();
    if let Some((format, range, flags)) = metadata {
        out["thinkingFormat"] = json!(format);
        out["thinkingRange"] = range.map_or(Value::Null, |(min, max)| json!({"min":min,"max":max}));
        for &(key, value) in flags {
            out[key] = value.into();
        }
    }
    if let Some(entry) = entry {
        out["thinkingFormat"] = Value::Null;
        out["thinkingRange"] = Value::Null;
        for (key, value) in entry {
            if key != "vision" {
                let field = if key == "format" { "thinkingFormat" } else { key.as_str() };
                out[field] = value.clone();
            }
        }
    }
    out
}

type Fields = serde_json::Map<String, Value>;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    capability_overrides: Vec<Override>,
    capability_aliases: Vec<Alias>,
    command_code_text_only: Vec<String>,
}

#[derive(serde::Deserialize)]
struct Override {
    #[serde(default)]
    provider: String,
    model: String,
    caps: Fields,
}

#[derive(serde::Deserialize)]
struct Alias {
    alias: String,
    provider: String,
}

#[derive(Default)]
struct Overrides {
    by_provider: std::collections::HashMap<String, std::collections::HashMap<String, Fields>>,
    aliases: std::collections::HashMap<String, String>,
    text_only: std::collections::HashSet<String>,
}

static OVERRIDES: std::sync::LazyLock<Overrides> = std::sync::LazyLock::new(|| {
    let manifest: Manifest = serde_json::from_str(include_str!(
        "../../../web/src/public-providers/manifest.json"
    )).expect("validated capability manifest");
    let mut index = Overrides::default();
    for row in manifest.capability_overrides {
        index.by_provider.entry(row.provider).or_default().insert(row.model, row.caps);
    }
    for row in manifest.capability_aliases {
        index.aliases.insert(row.alias, row.provider);
    }
    for id in manifest.command_code_text_only {
        index.text_only.insert(id.rsplit('/').next().unwrap_or(&id).to_ascii_lowercase());
    }
    index
});

fn scoped(provider: &str, id: &str) -> Option<Profile> {
    if let Some(c) = codebuddy(provider, id) {
        return Some(Profile(c.vision, c.search, c.reasoning, c.context_window, c.max_output));
    }
    provider_entry(provider, id).map(profile)
}

pub(super) fn provider_entry(provider: &str, id: &str) -> Option<&'static Fields> {
    if provider.is_empty() {
        return None;
    }
    let key = match provider {
        "cbcn" => "codebuddy-cn",
        "cbai" => "codebuddy-intl",
        _ => OVERRIDES.aliases.get(provider).map_or(provider, String::as_str),
    };
    let models = OVERRIDES.by_provider.get(key)?;
    models.get(id).or_else(|| models.get(buddy_id(provider, id)?))
        .or_else(|| models.get(&format!("{key}/{id}")))
}

fn profile(caps: &Fields) -> Profile {
    let flag = |key: &str| caps.get(key).and_then(Value::as_bool).unwrap_or(false);
    let limit = |key: &str, default| caps.get(key).and_then(Value::as_u64)
        .and_then(|n| u32::try_from(n).ok()).unwrap_or(default);
    Profile(flag("vision"), flag("search"), flag("reasoning"),
            limit("contextWindow", DEFAULT.3), limit("maxOutput", DEFAULT.4))
}

fn resolve(provider: &str, id: &str) -> (Value, Option<Metadata>, Option<&'static Fields>) {
    if let Some(c) = codebuddy(provider, id) {
        return (project(Profile(c.vision, c.search, c.reasoning, c.context_window, c.max_output)), None, None);
    }
    let base = id.rsplit('/').next().unwrap_or(id);
    if let Some(entry) = provider_entry(provider, id).or_else(|| provider_entry(provider, base)) {
        return (project(profile(entry)), None, Some(entry));
    }
    if provider == "commandcode" || provider == "cmc" {
        let vision = !OVERRIDES.text_only.contains(&base.to_ascii_lowercase());
        let details: Metadata = (Some("commandcode"), None, &[("thinkingEffortSupported", true)]);
        return (project(Profile(vision, false, true, 1_000_000, 200_000)), Some(details), None);
    }
    let mut normal = base.to_owned();
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    let mut parts = base.split('-');
    if let (Some(prefix), Some(a), Some(b)) = (parts.next(), parts.next(), parts.next())
        && prefix.eq_ignore_ascii_case("glm") && digits(a) && digits(b)
    {
        normal = format!("glm-{a}.{b}{}", &base[5 + a.len() + b.len()..]);
    }
    let entry = OVERRIDES.by_provider.get("").and_then(|models| {
        models.get(base).or_else(|| models.get(id)).or_else(|| models.get(&normal))
    });
    let (mut result, metadata) = if let Some(caps) = entry {
        (profile(caps), None)
    } else {
        let (result, details) = family(id, &normal);
        (result, Some(details))
    };
    result.0 |= vision_name(id);
    (project(result), metadata, entry)
}

fn vision_name(id: &str) -> bool {
    let lower = id.to_ascii_lowercase();
    let sep = ['-', '_', '/', ':', '.'];
    if [
        "stable-image",
        "nanobanana",
        "imagine",
        "t2v",
        "i2v",
        "flux",
        "dall",
        "sdxl",
        "diffusion",
        "embed",
        "rerank",
        "guard",
        "moderation",
        "tts",
        "stt",
        "whisper",
        "voice",
        "speech",
        "audio",
    ]
    .iter()
    .any(|word| lower.contains(*word))
        || lower
            .as_bytes()
            .windows(10)
            .any(|w| w.starts_with(b"gen") && w[3].is_ascii_digit() && w.ends_with(b"_image"))
        || lower.split(sep).any(|s| matches!(s, "image" | "img"))
    {
        return false;
    }
    let mut rest = lower.as_str();
    let mut prev = "";
    loop {
        let end = rest.find(sep).unwrap_or(rest.len());
        let word = &rest[..end];
        if matches!(
            word,
            "vision" | "vl" | "vlm" | "multimodal" | "omni" | "visual"
        ) || [
            "llava",
            "pixtral",
            "internvl",
            "cogvlm",
            "minicpm-v",
            "moondream",
            "idefics",
            "fuyu",
        ]
        .iter()
        .any(|p| rest.starts_with(*p))
        {
            return true;
        }
        if let Some(number) = word.strip_suffix('v')
            && !number.is_empty()
            && number.bytes().all(|b| b.is_ascii_digit())
            && (prev == "glm-"
                || (prev.ends_with('.')
                    && prev
                        .as_bytes()
                        .iter()
                        .rev()
                        .nth(1)
                        .is_some_and(u8::is_ascii_digit)))
        {
            return true;
        }
        if end == rest.len() {
            return false;
        }
        prev = &rest[..=end];
        rest = &rest[end + 1..];
    }
}

fn family(id: &str, base: &str) -> (Profile, Metadata) {
    let lower = base.to_ascii_lowercase();
    let mut folded = String::new();
    let mut space = false;
    for ch in lower.chars() {
        let is_sep = ch == '_' || ch.is_whitespace();
        if !is_sep {
            folded.push(ch);
        } else if !space {
            folded.push('-');
        }
        space = is_sep;
    }
    let names = [lower, id.to_ascii_lowercase(), folded];
    for &(pattern, profile, metadata) in RULES {
        if names.iter().any(|name| {
            let mut rest = name.as_str();
            for (i, part) in pattern.split('*').enumerate() {
                if part.is_empty() {
                    continue;
                }
                let Some((before, after)) = rest.split_once(part) else {
                    return false;
                };
                if i == 0 && !before.is_empty() {
                    return false;
                }
                rest = after;
            }
            true
        }) {
            return (profile, metadata);
        }
    }
    (DEFAULT, (None, None, &[]))
}

include!("capability_patterns.rs");
