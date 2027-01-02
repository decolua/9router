mod registry;
pub use registry::ALL;

pub struct Provider {
    pub id: &'static str,
    pub auth_modes: &'static [&'static str],
    pub category: &'static str,
    pub ui_alias: &'static str,
    pub service_kinds: &'static [&'static str],
    pub hidden_kinds: &'static [&'static str],
    pub media_priority: Option<u32>,
    pub alias: &'static str,
    pub name: &'static str,
    pub endpoint: &'static str,
    pub alternates: &'static [&'static str],
    pub format: &'static str,
    pub force_stream: bool,
    pub hidden: bool,
    pub models: Option<&'static [Model]>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Caps {
    pub vision: bool,
    pub pdf: bool,
    pub audio_input: bool,
    pub video_input: bool,
    pub image_output: bool,
    pub audio_output: bool,
    pub search: bool,
    pub tools: bool,
    pub reasoning: bool,
    pub thinking_can_disable: bool,
    pub context_window: u32,
    pub max_output: u32,
    pub long_decode: bool,
}

fn slice_empty(values: &&[&str]) -> bool {
    values.is_empty()
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Options {
    #[serde(skip_serializing_if = "slice_empty")]
    pub params: &'static [&'static str],
    #[serde(skip_serializing_if = "slice_empty")]
    pub capabilities: &'static [&'static str],
    #[serde(skip_serializing_if = "slice_empty")]
    pub response_formats: &'static [&'static str],
    #[serde(skip_serializing_if = "slice_empty")]
    pub thinking_levels: &'static [&'static str],
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_length: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_output_tokens: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dimensions: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quota_family: Option<&'static str>,
}

impl Options {
    const EMPTY: Self = Self {
        params: &[], capabilities: &[], response_formats: &[], thinking_levels: &[],
        context_length: None, max_output_tokens: None, dimensions: None, quota_family: None,
    };
}

pub struct Model {
    pub caps: Option<&'static Caps>,
    pub options: Options,
    pub id: &'static str,
    pub name: &'static str,
    pub kind: &'static str,
    pub upstream: &'static str,
}

pub fn lookup(id: &str) -> Option<&'static Provider> {
    ALL.iter().rev().find(|p| p.id == id)
        .or_else(|| ALL.iter().rev().find(|p| p.alias == id))
}

pub fn model_provider_id(prefix: &str) -> Option<&'static str> {
    lookup(prefix).map(|provider| provider.id).or_else(|| {
        registry::PROVIDER_ALIASES.iter()
            .find_map(|&(alias, id)| (alias == prefix).then_some(id))
    })
}

pub fn upstream_name<'a>(provider: &str, model: &'a str) -> std::borrow::Cow<'a, str> {
    use std::borrow::Cow;
    let Some(entry) = lookup(provider) else { return Cow::Borrowed(model) };
    let Some(models) = entry.models else { return Cow::Borrowed(model) };
    let base = model.trim_end().strip_suffix(')').and_then(|s| s.rsplit_once('('))
        .filter(|(_, tag)| !tag.is_empty() && !tag.contains(')'))
        .map_or(model, |(name, _)| name.trim_end());
    if base.is_empty() || models.iter().any(|m| m.id == base || m.id == model) {
        return Cow::Borrowed(model);
    }
    if let Some(found) = models.iter().find(|m| m.id.split_once('/') == Some((entry.alias, base))) {
        if base == model { return Cow::Borrowed(found.id); }
        return Cow::Owned(format!("{}{}", found.id, &model[base.len()..]));
    }
    if entry.id == "nvidia" && !base.contains('/') {
        return Cow::Owned(format!("{}/{model}", entry.alias));
    }
    Cow::Borrowed(model)
}

pub fn model_matches(provider_id: &str, model: &str, kind: &str) -> bool {
    let entry = lookup(provider_id);
    let Some(entry) = entry else { return false };
    let base = match model.rsplit_once('(') {
        Some((head, tail)) if tail.ends_with(')') && !head.trim_end().is_empty() => head.trim_end(),
        _ => model,
    };
    entry
        .models
        .is_some_and(|models| models.iter().any(|item| {
            (item.kind == kind || (kind == "image" && item.caps.is_some_and(|caps| caps.image_output)))
                && (item.id == model || item.id == base || item.id.strip_prefix(entry.id).and_then(|s| s.strip_prefix('/')) == Some(base))
        }))
}

pub fn models(id: &str) -> Option<&'static [Model]> {
    let alias = lookup(id).map_or(id, |p| p.alias);
    if let Some((_, entries)) = registry::TTS.iter().find(|(key, _)| *key == alias) {
        return Some(*entries);
    }
    ALL.iter().rev().filter(|p| p.alias == alias).find_map(|p| p.models)
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicProvider {
    pub id: &'static str,
    pub category: &'static str,
    pub ui_alias: &'static str,
    pub service_kinds: &'static [&'static str],
    pub hidden_kinds: &'static [&'static str],
    pub media_priority: Option<u32>,
    pub alias: &'static str,
    pub name: &'static str,
    pub models: Vec<PublicModel>,
}

#[derive(serde::Serialize)]
pub struct PublicModel {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub caps: Option<&'static Caps>,
    #[serde(flatten)]
    pub options: &'static Options,
    pub id: &'static str,
    pub name: &'static str,
    pub kind: &'static str,
}

pub fn public_catalog(allowed: impl Fn(&Provider) -> bool) -> Vec<PublicProvider> {
    ALL.iter().filter(|p| !p.hidden && allowed(p)).map(|p| PublicProvider {
        id: p.id,
        alias: p.alias,
        ui_alias: p.ui_alias,
        service_kinds: p.service_kinds,
        hidden_kinds: p.hidden_kinds,
        media_priority: p.media_priority,
        category: p.category,
        name: p.name,
        models: models(p.id).unwrap_or_default().iter().map(|m| PublicModel {
            id: m.id, name: m.name, kind: m.kind, caps: m.caps, options: &m.options,
        }).collect(),
    }).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flat_tts_tables_are_not_providers() {
        assert!(lookup("openai-tts-voices").is_none());
        assert_eq!(models("openai-tts-voices").unwrap().len(), 13);
        assert_eq!(models("gemini-tts-voices").unwrap()[0].id, "Zephyr");
        assert!(models("google-tts").unwrap().iter().any(|m| m.id == "vi"));
    }

    #[test]
    fn registry_visibility() {
        assert_eq!(ALL.len(), 140);
        assert_eq!(lookup("cx").unwrap().id, "codex");
        assert!(!lookup("openai").unwrap().force_stream);
        assert!(lookup("codex").unwrap().force_stream);
        let public = public_catalog(|p| matches!(p.id, "openai"));
        assert_eq!(public.len(), 1);
        let value = serde_json::to_value(&public[0]).unwrap();
        assert_eq!(value["id"], "openai");
        assert_eq!(value["serviceKinds"][1], "embedding");
        assert_eq!(value["models"][0]["caps"]["vision"], true);
        let codex = serde_json::to_value(public_catalog(|p| p.id == "codex")).unwrap();
        let models = codex[0]["models"].as_array().unwrap();
        let model = |id: &str| models.iter().find(|m| m["id"] == id).unwrap();
        assert_eq!(model("transcribe")["responseFormats"][1], "text");
        assert_eq!(model("gpt-image-2.5")["capabilities"][1], "edit");
        assert_eq!(model("gpt-6.3-astra")["thinkingLevels"][5], "persistent");
        let json = serde_json::to_string(&public_catalog(|_| true)).unwrap();
        for internal in ["://", "endpoint", "upstream", "forceStream", "thinkingFormat", "alternates"] {
            assert!(!json.contains(internal));
        }
    }
}
