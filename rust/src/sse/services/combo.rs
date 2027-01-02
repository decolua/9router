use super::{Failure, Result, model::Catalog};
use crate::open_sse::{
    executors::GOOGLE_AI_PLAN,
    providers::{self, Caps},
};
use serde_json::Value;
use std::{borrow::Cow, collections::HashSet};

const DEFAULT_ADAPTER: &str = "oc/mimo-v2.6-flash-free";
const DEFAULT_WINDOW: u32 = 200_000;
const CAPABILITIES: [&str; 4] = ["vision", "pdf", "audioInput", "videoInput"];

// Compare absolute deadlines so time spent trying later members is not counted twice.
#[derive(Default)]
pub(super) struct RetryAfter(Option<chrono::DateTime<chrono::Utc>>);

impl RetryAfter {
    pub fn record(&mut self, delay: &http::HeaderValue) {
        let Ok(raw) = delay.to_str() else { return };
        let raw = raw.trim();
        let now = chrono::Utc::now();
        let until = if raw.bytes().all(|b| b.is_ascii_digit()) {
            raw.parse::<i64>().ok().and_then(chrono::Duration::try_seconds)
                .and_then(|d| now.checked_add_signed(d))
        } else {
            chrono::DateTime::parse_from_rfc2822(raw).ok().map(|d| d.to_utc())
        };
        if let Some(until) = until.filter(|t| *t >= now) {
            self.record_until(until);
        }
    }

    pub fn record_until(&mut self, until: chrono::DateTime<chrono::Utc>) {
        self.0 = Some(self.0.map_or(until, |previous| previous.min(until)));
    }

    pub fn deadline(&self) -> Option<chrono::DateTime<chrono::Utc>> {
        self.0
    }

    pub fn header(&self) -> Option<http::HeaderValue> {
        let remaining = (self.0? - chrono::Utc::now()).num_milliseconds().max(0);
        Some(((remaining + 999) / 1000).into())
    }
}

fn items(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}

// Match the decimal prefix accepted by parseInt(value, 10).
fn sticky_limit(value: &Value) -> Value {
    let raw = value.as_str().map(str::trim_start).unwrap_or_default();
    let digits = raw.strip_prefix('+').unwrap_or(raw);
    let end = digits.bytes().take_while(u8::is_ascii_digit).count();
    let limit = digits[..end].parse::<u64>().ok()
        .or_else(|| value.as_u64())
        .or_else(|| value.as_f64().map(|n| n as u64))
        .unwrap_or(1);
    Value::from(limit.max(1))
}

fn mime(v: &Value) -> Option<&str> {
    v.as_str()?
        .strip_prefix("data:")?
        .split([';', ','])
        .next()
        .filter(|s| !s.is_empty())
}

#[derive(Default)]
struct Required(Vec<&'static str>);

impl Required {
    fn add(&mut self, cap: &'static str) {
        if !self.0.contains(&cap) {
            self.0.push(cap);
        }
    }

    fn media(&mut self, kind: &str) {
        match kind.split_once('/') {
            Some(("image", _)) => self.add("vision"),
            Some(("audio", _)) => self.add("audioInput"),
            Some(("video", _)) => self.add("videoInput"),
            _ if kind == "application/pdf" => self.add("pdf"),
            _ => (),
        }
    }

    fn detect(body: &Value) -> Self {
        let mut req = Self::default();
        let contents = body
            .get("contents")
            .filter(|v| !v.is_null())
            .unwrap_or(&body["request"]["contents"]);
        for (turns, key, messages) in [
            (&body["messages"], "content", true),
            (&body["input"], "content", false),
            (contents, "parts", false),
        ] {
            let turns = items(turns);
            let start = turns
                .iter()
                .rposition(|m| matches!(m["role"].as_str(), Some("assistant" | "model")))
                .map_or(0, |i| i + 1);
            for m in &turns[start..] {
                if messages {
                    if !items(&m["images"]).is_empty() {
                        req.add("vision");
                    }
                    fn truthy(value: &Value) -> bool {
                        match value {
                            Value::Null => false,
                            Value::Bool(b) => *b,
                            Value::Number(n) => n.as_f64() != Some(0.0),
                            Value::String(s) => !s.is_empty(),
                            Value::Array(_) | Value::Object(_) => true,
                        }
                    }
                    let attachments = m.get("experimental_attachments")
                        .filter(|v| truthy(v))
                        .unwrap_or(&m["attachments"]);
                    for a in items(attachments) {
                        let kind = [&a["contentType"], &a["mediaType"]]
                            .into_iter()
                            .find(|v| truthy(v));
                        if let Some(t) = kind {
                            if let Some(t) = t.as_str() {
                                req.media(t);
                            }
                        } else if let Some(t) = mime(&a["url"]) {
                            req.media(t);
                        } else if truthy(&a["url"]) || truthy(&a["data"]) {
                            req.add("vision");
                        }
                    }
                    if truthy(&m["image_url"]) || truthy(&m["image"]) {
                        req.add("vision");
                    }
                    if truthy(&m["audio_url"]) || truthy(&m["audio"]) {
                        req.add("audioInput");
                    }
                    if let Some(text) = m[key].as_str() {
                        for (uri, cap) in [
                            ("data:image/", "vision"),
                            ("data:audio/", "audioInput"),
                            ("data:application/pdf", "pdf"),
                        ] {
                            if text.contains(uri) {
                                req.add(cap);
                                break;
                            }
                        }
                    }
                }
                for b in items(&m[key]) {
                    match b["type"].as_str() {
                        Some("image_url" | "image" | "input_image") => req.add("vision"),
                        Some("audio_url" | "audio" | "input_audio") => req.add("audioInput"),
                        Some("video_url" | "video" | "input_video") => req.add("videoInput"),
                        Some("file" | "document" | "input_file") => {
                            if b["input_audio"]["format"].is_string() {
                                req.add("audioInput");
                            } else {
                                req.media(
                                    mime(&b["file"]["file_data"])
                                        .or(b["source"]["media_type"].as_str())
                                        .or_else(|| mime(&b["source"]["data"]))
                                        .unwrap_or("application/pdf"),
                                );
                            }
                        }
                        _ => (),
                    }
                    if let Some(t) = b["inlineData"]["mimeType"]
                        .as_str()
                        .or(b["fileData"]["mimeType"].as_str())
                    {
                        req.media(t);
                    }
                }
            }
        }
        req
    }

    fn supports(&self, c: &Caps) -> bool {
        self.0.iter().all(|k| match *k {
            "vision" => c.vision,
            "pdf" => c.pdf,
            "audioInput" => c.audio_input,
            "videoInput" => c.video_input,
            _ => false,
        })
    }
}

type Batch = std::sync::Arc<std::sync::Mutex<Vec<Branch<String>>>>;
pub(super) type Seat<'a> = Branch<&'a str>;

#[derive(Default)]
pub(super) struct Branch<S> {
    pub name: S,
    pub panel: Vec<S>,
    pub inherited: bool,
    path: HashSet<S>,
    error_depth: Option<usize>,
    defer: Option<usize>,
    adapter_window: Option<u32>,
    sticky: Vec<system_one::Binding>,
    fusion_context: Option<(String, Option<system_one::Session>)>,
    slots: Vec<(String, Batch)>,
    waiting: Option<Batch>,
    resume: Vec<Branch<String>>,
}

impl<'a> Branch<&'a str> {
    fn snapshot(self) -> Branch<String> {
        Branch {
            name: self.name.to_owned(),
            inherited: self.inherited,
            panel: self.panel.into_iter().map(str::to_owned).collect(),
            path: self.path.into_iter().map(str::to_owned).collect(),
            error_depth: Some(0),
            defer: None,
            adapter_window: self.adapter_window,
            sticky: self.sticky,
            fusion_context: None,
            slots: Vec::new(),
            waiting: self.waiting,
            resume: self.resume,
        }
    }
}

impl Branch<String> {
    fn borrow_seat(&self) -> Seat<'_> {
        Seat {
            name: &self.name,
            inherited: self.inherited,
            panel: self.panel.iter().map(String::as_str).collect(),
            path: self.path.iter().map(String::as_str).collect(),
            error_depth: Some(0),
            defer: None,
            adapter_window: self.adapter_window,
            sticky: self.sticky.clone(),
            fusion_context: None,
            slots: Vec::new(),
            waiting: self.waiting.clone(),
            resume: Vec::new(),
        }
    }
}

#[path = "system_one/mod.rs"]
mod system_one;

type Candidate<'a> = (&'a str, bool, Option<u32>);

#[derive(Default)]
pub(super) struct AttemptErrors {
    pub first_request_error: Option<Failure>,
    pub first_request_delay: Option<http::HeaderValue>,
    first_status: Option<u16>,
    pub last: Option<Failure>,
}

impl AttemptErrors {
    pub fn fallback(&mut self, error: Failure) {
        self.first_status.get_or_insert(error.0);
        self.last = Some(error);
    }

    pub fn request(&mut self, error: Failure, delay: Option<http::HeaderValue>) {
        if self.first_request_error.is_none() {
            self.first_request_error = Some(error);
            self.first_request_delay = delay;
        }
    }

    pub fn exhausted(self) -> Failure {
        let Failure(status, message) = self.last
            .unwrap_or_else(|| Failure(503, "All combo models unavailable".into()));
        let status = if message.to_ascii_lowercase().contains("no credentials") {
            503
        } else {
            self.first_status.unwrap_or(status)
        };
        Failure(status, message)
    }
}

#[derive(Default)]
pub(super) struct ChatErrors {
    parents: Vec<AttemptErrors>,
    pub current: AttemptErrors,
}

impl ChatErrors {
    // Unwind before expanding the next sibling, even if it has the same combo name.
    fn enter(&mut self, depth: usize) {
        while self.parents.len() > depth {
            let Some(parent) = self.parents.pop() else { break };
            let child = std::mem::replace(&mut self.current, parent);
            if let Some(error) = child.first_request_error {
                // A bare combo name has no Claude-specific model-level 429 priority.
                if error.0 == 429 {
                    self.current.fallback(error);
                } else {
                    self.current.request(error, child.first_request_delay);
                }
            } else if child.last.is_some() {
                self.current.fallback(child.exhausted());
            }
        }
        while self.parents.len() < depth {
            self.parents.push(std::mem::take(&mut self.current));
        }
    }

    pub fn finish(mut self) -> AttemptErrors {
        self.enter(0);
        self.current
    }
}

pub(super) struct Routes<'a> {
    stack: Vec<Seat<'a>>,
    catalog: &'a Catalog,
    cfg: &'a Value,
    allow: Option<&'a [String]>,
    required: Required,
    combo: bool,
    prompt: String,
    session: Option<system_one::Session>,
    fusion_child: bool,
    export: Option<Batch>,
    deferred: usize,
}

impl<'a> Routes<'a> {
    pub fn new(
        name: &'a str,
        catalog: &'a Catalog,
        cfg: &'a Value,
        body: &Value,
        allow: Option<&'a [String]>,
    ) -> Self {
        let combo = !name.contains('/') && catalog.combos.contains_key(name);
        Self {
            stack: vec![Seat { name, ..Seat::default() }],
            catalog,
            cfg,
            allow,
            required: Required::detect(body),
            combo,
            prompt: if combo {
                system_one::prompt(body)
            } else {
                String::new()
            },
            session: None,
            fusion_child: false,
            export: None,
            deferred: 0,
        }
    }

    pub fn inside_fusion(mut self, parent: &'a Seat<'a>, inherited: bool) -> Self {
        if !parent.resume.is_empty() {
            self.stack = parent.resume.iter().map(Branch::borrow_seat).collect();
        } else {
            let first = &mut self.stack[0];
            first.inherited = inherited;
            first.path.clone_from(&parent.path);
            if let Some((_, slot)) = parent.slots.iter().find(|(id, _)| id == first.name) {
                self.export = Some(slot.clone());
                first.defer = Some(0);
            }
        }
        // Never send the judge's synthesized panel answers to the router.
        (self.prompt, self.session) = parent.fusion_context.clone().unwrap_or_default();
        self.fusion_child = true;
        self.combo = true;
        self
    }

    pub fn has_next(&self) -> bool {
        !self.stack.is_empty()
    }

    pub fn is_combo(&self) -> bool {
        self.combo
    }

    fn combo_members(&self, name: &str) -> Option<&'a Value> {
        if name.contains('/') {
            return None;
        }
        self.catalog.combos.get(name)
    }

    fn supported_window(&self, name: &str) -> Option<u32> {
        let caps = if name.contains('/') {
            let (provider, model) = self.catalog.resolve(name).ok()?;
            if let Some(c) = providers::models(&provider)
                .and_then(|models| models.iter().find(|m| m.id == model))
                .and_then(|m| m.caps)
            {
                return self.required.supports(c).then_some(c.context_window);
            }
            crate::ModelOps::infer_capabilities(&provider, &model)
        } else {
            // Rank bare names as written; resolve model aliases only for dispatch.
            crate::ModelOps::infer_capabilities("", name)
        };
        if !self.required.0.iter().all(|key| caps[*key] == true) {
            return None;
        }
        Some(
            caps["contextWindow"]
                .as_u64()
                .and_then(|n| u32::try_from(n).ok())
                .filter(|&n| n > 0)
                .unwrap_or(DEFAULT_WINDOW),
        )
    }

    fn capable(&self, name: &'a str, path: &HashSet<&'a str>) -> bool {
        if self.required.0.is_empty() {
            return true;
        }
        let mut pending = vec![name];
        let mut seen: HashSet<&'a str> = path.clone();
        while let Some(id) = pending.pop() {
            if id.is_empty() || !seen.insert(id) {
                continue;
            }
            if let Some(children) = self.combo_members(id) {
                pending.extend(items(children).iter().filter_map(Value::as_str));
            } else if self.supported_window(id).is_some() {
                return true;
            }
        }
        false
    }

    fn has_non_plan_leaf(&self, models: &[Candidate<'a>], path: &HashSet<&'a str>) -> bool {
        self.plan_leaf_state(models, path) == Some(false)
    }

    // None means no valid leaf; only a confirmed plan leaf blocks explicit smart routing.
    fn plan_leaf_state(&self, models: &[Candidate<'a>], path: &HashSet<&'a str>) -> Option<bool> {
        let mut found = None;
        let mut pending: Vec<_> = models.iter().map(|m| m.0).collect();
        let mut seen = path.clone();
        while let Some(id) = pending.pop() {
            if id.is_empty() || !seen.insert(id) {
                continue;
            }
            if let Some(children) = self.combo_members(id) {
                pending.extend(items(children).iter().filter_map(Value::as_str));
            } else if let Some(provider) = self.catalog.leaf_provider(id) {
                // A sibling cannot authorize an automatic detour around a plan grant.
                if provider == GOOGLE_AI_PLAN {
                    return Some(true);
                }
                found = Some(false);
            }
        }
        found
    }

    fn adapter_allowed(&self, name: &'a str, path: &HashSet<&'a str>) -> bool {
        let Some(list) = self.allow else {
            return true;
        };
        // A pool entry must not grant access to an unlisted nested destination.
        let mut pending = vec![name];
        let mut seen = path.clone();
        while let Some(id) = pending.pop() {
            if id.is_empty() || !seen.insert(id) {
                continue;
            }
            if !matches!(self.catalog.allowed(id, list), Ok(true)) {
                return false;
            }
            if let Some(children) = self.catalog.combos.get(id) {
                pending.extend(items(children).iter().filter_map(Value::as_str));
            }
        }
        true
    }

    fn prepare(
        &mut self,
        seat: &mut Seat<'a>,
        members: Option<&'a Value>,
    ) -> Result<Vec<Candidate<'a>>> {
        let name = seat.name;
        let cfg = self.cfg;
        let mut models: Vec<Candidate<'a>> = Vec::new();
        if let Some(members) = members {
            seat.path.insert(name);
            let members = members
                .as_array()
                .ok_or_else(|| Failure(400, "Invalid combo members".into()))?;
            for id in members.iter().filter_map(Value::as_str) {
                if !id.is_empty() && !seat.path.contains(id) {
                    models.push((id, self.capable(id, &seat.path), seat.adapter_window));
                }
            }
            if models.is_empty() {
                return Err(Failure(400, "No reachable combo members".into()));
            }
        } else {
            models.push((name, self.capable(name, &seat.path), None));
        }
        // A nested combo inherits the lookup opened by its bare name in the parent.
        let combo_lookup = members.is_some()
            && !self.required.0.is_empty()
            && (seat.path.len() > 1 || models.iter().any(|m| !m.0.contains('/')));
        let pools = &cfg["capacityAdapter"];
        let enabled = |v: &Value| v.is_array() || (v.is_object() && v["enabled"] != false);
        // A cycle without leaves cannot authorize an adapter.
        if !models.iter().any(|m| m.1) && self.has_non_plan_leaf(&models, &seat.path) {
            let mut extra: Vec<Candidate<'a>> = Vec::new();
            for key in CAPABILITIES {
                let pool = &pools[key];
                if !enabled(pool) {
                    continue;
                }
                let mut ids: Vec<_> = items(if pool.is_array() {
                    pool
                } else {
                    &pool["models"]
                })
                .iter()
                .filter_map(|v| v["model"].as_str().or(v.as_str()))
                .filter(|s| !s.is_empty())
                .collect();
                if ids.is_empty() {
                    ids.push(DEFAULT_ADAPTER);
                }
                for id in ids {
                    let id = if id == "oc/mimo-v2.5-free" {
                        DEFAULT_ADAPTER
                    } else {
                        id
                    };
                    if seat.path.contains(id) || extra.iter().chain(&models).any(|m| m.0 == id) {
                        continue;
                    }
                    let window = if self.catalog.combos.contains_key(id) {
                        if !combo_lookup || id.contains('/') || !self.capable(id, &seat.path) {
                            continue;
                        }
                        Some(DEFAULT_WINDOW)
                    } else if let Some(window) = self.supported_window(id) {
                        Some(window)
                    } else {
                        continue;
                    };
                    if self.adapter_allowed(id, &seat.path) {
                        extra.push((id, true, window));
                    }
                }
            }
            extra.append(&mut models);
            models = extra;
        }
        if members.is_some() {
            match self.configured_strategy(name) {
                "round-robin" => crate::ModelOps::rotate_combo(
                    name,
                    &mut models,
                    &sticky_limit(&cfg["comboStickyRoundRobinLimit"]),
                ),
                "fusion" => {
                    return Err(Failure(503, "Fusion requires chat routing".into()));
                }
                _ => (),
            }
        } else if models.len() > 1 {
            self.combo = true;
            if self
                .required
                .0
                .iter()
                .map(|k| &pools[*k])
                .find(|v| enabled(v))
                .is_some_and(|v| v["roundRobin"] == true)
            {
                crate::ModelOps::rotate_combo(name, &mut models, &Value::Null);
            }
        }
        Ok(models)
    }

    fn configured_strategy(&self, name: &str) -> &str {
        self.cfg["comboStrategies"][name]["fallbackStrategy"]
            .as_str()
            .filter(|s| !s.is_empty())
            .or_else(|| self.cfg["comboStrategy"].as_str().filter(|s| !s.is_empty()))
            .unwrap_or("fallback")
    }

    fn strategy(&self, name: &str, strategy: &str) -> bool {
        self.combo_members(name).is_some() && self.configured_strategy(name) == strategy
    }

    fn smart_enabled(&self, name: &str, models: &[Candidate<'_>]) -> bool {
        if !self.fusion_child {
            return self.strategy(name, "smart");
        }
        let cfg = &self.cfg["comboStrategies"][name];
        let router = cfg["routerModel"].as_str().map(str::trim)
            .filter(|value| !value.is_empty()).unwrap_or(system_one::DEFAULT_ROUTER);
        cfg["fallbackStrategy"] == "smart"
            && self.allow.is_none_or(|list| {
                matches!(self.catalog.allowed(router, list), Ok(true))
                    && models.iter().all(|m| matches!(self.catalog.allowed(m.0, list), Ok(true)))
            })
    }

    fn enqueue(
        &mut self,
        seat: Seat<'a>,
        mut models: Vec<Candidate<'a>>,
        binding: Option<system_one::Binding>,
    ) {
        models.sort_by_key(|m| !m.1);
        let split = models.partition_point(|m| m.1);
        let defer = !self.required.0.is_empty() && (split >= 2 || seat.defer.is_some());
        let mut children = models
            .into_iter()
            .map(|(name, capable, adapter_window)| Seat {
                name,
                panel: Vec::new(),
                // Only declared edges pass the grant; capacity adapters keep their own gate.
                inherited: seat.inherited && self.combo_members(seat.name).is_some_and(|members|
                    items(members).iter().any(|id| id.as_str() == Some(name))),
                path: seat.path.clone(),
                // Deferred attempts are evaluated by the caller, not by this combo.
                error_depth: Some(match seat.error_depth {
                    None => 0,
                    Some(depth) if !capable && seat.defer.is_some() => depth,
                    Some(depth) => depth + 1,
                }),
                defer: None,
                adapter_window,
                sticky: seat
                    .sticky
                    .iter()
                    // Handed-off attempts belong to the child, not the exhausted parent selection.
                    .filter(|_| capable || seat.defer.is_none())
                    .cloned()
                    .chain(binding.iter().filter(|b| b.model == name).cloned())
                    .collect(),
                ..Seat::default()
            })
            .collect::<Vec<_>>();
        let later = children.split_off(split);
        let index = seat.defer.unwrap_or(self.stack.len());
        let boundary = defer.then_some(index + later.len());
        self.queue(index, later);
        for mut child in children.into_iter().rev() {
            child.defer = boundary;
            self.stack.push(child);
        }
    }

    fn queue(&mut self, index: usize, later: Vec<Seat<'a>>) {
        if self.export.is_some() && index <= self.deferred {
            self.deferred += later.len();
        }
        self.stack.splice(index..index, later.into_iter().rev());
    }

    fn panel(&mut self, seat: &mut Seat<'a>, members: Option<&'a Value>) {
        seat.path.insert(seat.name);
        let mut remaining = Vec::new();
        let mut later = Vec::new();
        for id in members.into_iter().flat_map(items).filter_map(Value::as_str) {
            if id.trim().is_empty() || seat.path.contains(id) {
                continue;
            }
            if seat.defer.is_some() && !self.capable(id, &seat.path) {
                remaining.push(id);
                continue;
            }
            seat.panel.push(id);
            if seat.defer.is_some()
                && self.combo_members(id).is_some()
                && !seat.slots.iter().any(|(name, _)| name == id)
            {
                // Reserve one position per member, independent of parallel completion order.
                let slot = Batch::default();
                seat.slots.push((id.to_owned(), slot.clone()));
                later.push(Seat {
                    name: seat.name,
                    inherited: seat.inherited,
                    panel: vec![id],
                    path: seat.path.clone(),
                    adapter_window: seat.adapter_window,
                    error_depth: seat.error_depth,
                    waiting: Some(slot),
                    ..Seat::default()
                });
            }
        }
        if !remaining.is_empty() {
            later.push(Seat {
                name: seat.name,
                inherited: seat.inherited,
                panel: remaining,
                error_depth: seat.error_depth,
                path: seat.path.clone(),
                adapter_window: seat.adapter_window,
                ..Seat::default()
            });
        }
        if let Some(index) = seat.defer {
            self.queue(index, later);
        }
    }

    pub fn with_session(mut self, headers: &http::HeaderMap, body: &Value) -> Self {
        if self.combo {
            self.session = system_one::session(headers, body);
        }
        self
    }

    fn leaf(&self, seat: &Seat<'_>) -> bool {
        self.combo_members(seat.name).is_none()
            && (self.combo
                || self.required.0.is_empty()
                || seat.adapter_window.is_some()
                || !seat.path.is_empty())
    }

    pub fn failed(&self, seat: &Seat<'_>, terminal: bool) {
        for binding in &seat.sticky {
            // A nested combo may still succeed through another member.
            if terminal || !self.stack.iter().any(|s| s.sticky.contains(binding)) {
                binding.clear();
            }
        }
    }

    pub async fn next_chat(
        &mut self,
        pool: &sqlx::SqlitePool,
        errors: &mut ChatErrors,
    ) -> Option<Result<Seat<'a>>> {
        while !self.stack.is_empty() {
            if self.stack.len() == self.deferred && let Some(slot) = &self.export {
                let batch = self.stack.drain(..).map(Branch::snapshot).collect();
                *slot.lock().unwrap_or_else(|e| e.into_inner()) = batch;
                self.deferred = 0;
                return None;
            }
            let mut seat = self.stack.pop()?;
            errors.enter(seat.error_depth.unwrap_or_default());
            if let Some(slot) = seat.waiting.take() {
                // Re-enter through the original single-member panel to retain Fusion checks.
                seat.resume = std::mem::take(&mut *slot.lock().unwrap_or_else(|e| e.into_inner()));
                if seat.resume.is_empty() {
                    self.failed(&seat, false);
                    continue;
                }
            }
            if self.leaf(&seat) {
                return Some(Ok(seat));
            }
            let members = self.combo_members(seat.name);
            if self.fusion_child && !seat.inherited
                && let Some(list) = self.allow
            {
                match self.catalog.allowed(seat.name, list) {
                    Ok(true) => (),
                    Ok(false) => return Some(Err(Failure(403, "Fusion model not allowed".into()))),
                    Err(e) => return Some(Err(e)),
                }
            }
            if self.strategy(seat.name, "fusion") {
                if seat.panel.is_empty() {
                    self.panel(&mut seat, members);
                }
                if seat.panel.is_empty() {
                    self.failed(&seat, false);
                    return Some(Err(Failure(400, "No reachable combo members".into())));
                }
                seat.fusion_context = Some((self.prompt.clone(), self.session));
                return Some(Ok(seat));
            }
            let mut models = match self.prepare(&mut seat, members) {
                Ok(models) => models,
                Err(e) => {
                    self.failed(&seat, e.0 != 400);
                    return Some(Err(e));
                }
            };
            let binding = if self.smart_enabled(seat.name, &models)
                && self.plan_leaf_state(&models, &seat.path) != Some(true)
            {
                system_one::order(self, pool, &seat, &mut models).await
            } else {
                None
            };
            self.enqueue(seat, models, binding);
            if members.is_none() {
                return self.stack.pop().map(Ok);
            }
        }
        None
    }
}

impl<'a> Iterator for Routes<'a> {
    type Item = Result<Seat<'a>>;

    fn next(&mut self) -> Option<Self::Item> {
        while let Some(mut seat) = self.stack.pop() {
            if self.leaf(&seat) {
                return Some(Ok(seat));
            }
            let members = self.combo_members(seat.name);
            // Image and speech dispatch only direct members; never resolve a child combo as an alias.
            if members.is_some() && !seat.path.is_empty() {
                return Some(Err(Failure(400, "Invalid model format".into())));
            }
            let models = match self.prepare(&mut seat, members) {
                Ok(models) => models,
                Err(e) => return Some(Err(e)),
            };
            if self.strategy(seat.name, "smart") && models.len() > 1 && !self.prompt.is_empty() {
                return Some(Err(Failure(
                    503,
                    "Smart combo requires chat routing".into(),
                )));
            }
            self.enqueue(seat, models, None);
            if members.is_none() {
                return self.stack.pop().map(Ok);
            }
        }
        None
    }
}

fn length(v: &Value) -> usize {
    match v {
        Value::String(s) => s.encode_utf16().count(),
        Value::Object(_) => v.to_string().encode_utf16().count(),
        Value::Array(blocks) => blocks
            .iter()
            .filter(|b| b.is_object())
            .map(|b| {
                if b["text"].is_string() {
                    return length(&b["text"]);
                }
                match b["type"].as_str() {
                    Some("tool_use") => length(&b["name"]) + length(&b["input"]),
                    Some("tool_result") => length(&b["content"]),
                    _ if b["functionCall"].is_object() => {
                        length(&b["functionCall"]["name"]) + length(&b["functionCall"]["args"])
                    }
                    _ if b["functionResponse"].is_object() => {
                        length(&b["functionResponse"]["name"])
                            + length(&b["functionResponse"]["response"])
                    }
                    _ => 50,
                }
            })
            .sum(),
        _ => 0,
    }
}

fn is_call(m: &Value) -> bool {
    matches!(m["type"].as_str(), Some("function_call" | "custom_tool_call"))
}

fn is_output(m: &Value) -> bool {
    matches!(
        m["type"].as_str(),
        Some("function_call_output" | "custom_tool_call_output")
    )
}

fn has_call(m: &Value) -> bool {
    is_call(m)
        || (m["role"] == "assistant"
            && (!items(&m["tool_calls"]).is_empty()
                || items(&m["content"]).iter().any(|b| b["type"] == "tool_use")))
        || (m["role"] == "model" && items(&m["parts"]).iter().any(|b| b["functionCall"].is_object()))
}

fn block_length(value: &Value) -> usize {
    match value {
        Value::String(_) | Value::Array(_) => length(value),
        _ => 0,
    }
}

fn message_length(m: &Value) -> usize {
    let blocks = m.get("content").filter(|v| !v.is_null()).unwrap_or(&m["parts"]);
    let extra = if is_call(m) {
        length(&m["name"]) + length(m.get("arguments").filter(|v| !v.is_null()).unwrap_or(&m["input"]))
    } else if is_output(m) {
        length(&m["output"])
    } else if m["type"] == "reasoning" {
        block_length(&m["summary"])
    } else {
        0
    };
    extra + block_length(blocks)
        + items(&m["tool_calls"])
            .iter()
            .map(|call| length(&call["function"]["name"]) + length(&call["function"]["arguments"]))
            .sum::<usize>()
}

impl Seat<'_> {
    pub fn contains(&self, name: &str) -> bool {
        self.path.contains(name)
    }

    pub fn request<'b>(&self, body: &'b Value) -> Cow<'b, Value> {
        const HEAD_KEEP: usize = 6;
        const CHARS_PER_TOKEN: usize = 4;
        let Some(window) = self.adapter_window else {
            return Cow::Borrowed(body);
        };
        let window = if window == 0 { DEFAULT_WINDOW } else { window };
        let budget = window as usize * CHARS_PER_TOKEN * 4 / 5;
        let Some((key, messages)) = ["messages", "input", "contents"]
            .into_iter()
            .find_map(|key| body[key].as_array().map(|arr| (key, arr)))
        else {
            return Cow::Borrowed(body);
        };
        let base = length(&body["instructions"]) + length(&body["system"]);
        if base + messages.iter().map(message_length).sum::<usize>() <= budget {
            return Cow::Borrowed(body);
        }
        let (system, rest): (Vec<&Value>, Vec<&Value>) = messages
            .iter()
            .partition(|m| matches!(m["role"].as_str(), Some("system" | "developer")));
        let assistant = |m: &Value| {
            matches!(m["role"].as_str(), Some("assistant" | "model"))
                || is_call(m)
                || m["type"] == "reasoning"
        };
        let result = |m: &Value| {
            matches!(m["role"].as_str(), Some("tool" | "function"))
                || is_output(m)
                || (m["role"] == "user"
                    && (items(&m["content"]).iter().any(|b| b["type"] == "tool_result")
                        || items(&m["parts"]).iter().any(|b| b["functionResponse"].is_object())))
        };
        let mut tail = rest.iter().rposition(|m| assistant(m)).map_or(0, |i| i + 1);
        if rest[tail..].iter().any(|m| result(m)) {
            let mut needed: HashSet<&str> = HashSet::new();
            let mut satisfied = HashSet::new();
            let mut idless = false;
            let mut found_call = false;
            let original_tail = tail;
            let mut adjacent = true;
            for i in (0..rest.len()).rev() {
                let m = rest[i];
                if i < tail {
                    adjacent &= assistant(m);
                    if !adjacent && needed.is_empty() && (!idless || found_call) {
                        break;
                    }
                    tail = i;
                    found_call |= has_call(m);
                    let mut absorb = |id| {
                        satisfied.insert(id);
                        needed.remove(&id);
                    };
                    if is_call(m) && let Some(id) = m["call_id"].as_str().filter(|s| !s.is_empty()) {
                        absorb(id);
                    }
                    if m["role"] == "assistant" {
                        for call in items(&m["tool_calls"]).iter().chain(
                            items(&m["content"]).iter().filter(|b| b["type"] == "tool_use"),
                        ) {
                            if let Some(id) = call["id"].as_str().filter(|s| !s.is_empty()) {
                                absorb(id);
                            }
                        }
                    }
                }
                if result(m) {
                    let mut identified = false;
                    let ids = (m["role"] == "tool").then(|| m["tool_call_id"].as_str())
                        .into_iter()
                        .chain(is_output(m).then(|| m["call_id"].as_str()))
                        .chain(items(&m["content"]).iter()
                            .filter(|b| m["role"] == "user" && b["type"] == "tool_result")
                            .map(|b| b["tool_use_id"].as_str()));
                    for id in ids.flatten().filter(|s| !s.is_empty()) {
                        identified = true;
                        if !satisfied.contains(id) {
                            needed.insert(id);
                        }
                    }
                    idless |= !identified && i >= original_tail;
                }
            }
            while tail > 0 && rest[tail - 1]["type"] == "reasoning" {
                tail -= 1;
            }
        }
        let mut total = base
            + system
                .iter()
                .chain(&rest[tail..])
                .map(|m| message_length(m))
                .sum::<usize>();
        let mut head = 0;
        while head < tail && head < HEAD_KEEP {
            let mut end = head + 1;
            if assistant(rest[head]) {
                while end < tail && assistant(rest[end]) {
                    end += 1;
                }
                if rest[head..end].iter().any(|m| has_call(m)) {
                    while end < tail && result(rest[end]) {
                        end += 1;
                    }
                }
            }
            total += rest[head..end]
                .iter()
                .map(|m| message_length(m))
                .sum::<usize>();
            if total > budget {
                break;
            }
            head = end;
        }
        if head == tail {
            return Cow::Borrowed(body);
        }
        let mut trimmed = body.clone();
        trimmed[key] = Value::Array(
            system
                .into_iter()
                .chain(rest[..head].iter().copied())
                .chain(rest[tail..].iter().copied())
                .cloned()
                .collect(),
        );
        Cow::Owned(trimmed)
    }
}
