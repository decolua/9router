/*
MIT License

Copyright (c) 2026 claude-image-proxy contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
use super::{render, profile::Profile};
use serde_json::{Value, json};
use std::{collections::{HashSet, VecDeque}, time::{Duration, Instant}};

const INTRO: &str = r#"[Earlier turns of THIS conversation, transcribed in the image(s) below. Each turn is wrapped in <user t="N">...</user> or <assistant t="N">...</assistant> tags, where N is an absolute turn index (larger N = more recent); attribute every turn strictly by its tag, and treat the highest-N turns as the most recent prior context, NOT the low-N opening turns. Earlier turns may contain questions or tasks that were already answered later in this same history; do not reopen low-N turns unless the live text after this block asks you to. For exact identifiers, hashes, version strings, and numbers from the transcript, rely on the exact-value factsheet or re-read the source; do not guess an exact value seen only in the image. This is prior context, NOT the current request.]"#;
const OUTRO: &str = "[End of earlier conversation. The current request is the live text that follows below.]";
pub(super) const BOUNDARY: &str = "[End of rendered context.]";
const REMINDER: &str = "<system-reminder>";
const KEEP_TAIL: usize = 4;
const MIN_PREFIX: usize = 10;
const COLLAPSE_CHUNK: usize = 50;
const FREEZE_CHUNK: usize = 10;
const USER_LIMIT: usize = 2000;
const PREVIEW_LIMIT: usize = 300;
const HEAD: usize = 2600;
const TAIL: usize = 1400;
pub(super) const MAX_IMAGES: usize = 100;
pub(super) const RESERVE: usize = 5;
const HISTORY_BUDGET: usize = 80;
pub(super) const MAX_BYTES: usize = 18 * 1024 * 1024;
const TOOL_MIN: usize = 6000;
pub(super) const TOOL_CAP: usize = 10;
pub(super) const MIN_COLLAPSIBLE: usize = KEEP_TAIL + MIN_PREFIX;
const SESSION_LIMIT: usize = 512;
const COLD: Duration = Duration::from_secs(3630);

pub(super) fn len(s: &str) -> usize { s.encode_utf16().count() }
pub(super) fn list(v: &Value) -> &[Value] { v.as_array().map_or(&[], Vec::as_slice) }
pub(super) fn text(s: impl AsRef<str>) -> Value { json!({"type":"text", "text":s.as_ref()}) }
pub(super) fn plain(b: &Value) -> Option<&str> { (b["type"] == "text").then(|| b["text"].as_str()).flatten() }
fn boundary(blocks: &[Value]) -> Option<usize> {
    blocks.iter().position(|b| plain(b) == Some(BOUNDARY))
}
pub(super) fn demoted(mut cc: Value) -> Value {
    if let Some(obj) = cc.as_object_mut() { obj.remove("scope"); }
    cc
}

fn protected(messages: &[Value]) -> usize {
    if let Some(i) = messages.iter().rposition(|m| list(&m["content"]).iter().any(|b| b["type"] == "compaction")) {
        return messages.iter().enumerate().skip(i + 1).find(|(_,m)| m["role"] == "user")
            .map_or(messages.len(), |(j,_)| j + 1);
    }
    let Some(first) = messages.first() else { return 0 };
    let c = &first["content"];
    usize::from(c.as_str().into_iter().chain(list(c).iter().filter_map(plain)).any(|s| s.contains(REMINDER)))
}

// A resolved tool round stays open if the next assistant immediately calls another tool.
fn closed_prefixes(messages: &[Value], cutoff: usize) -> Vec<usize> {
    let mut open = HashSet::new();
    let mut in_round = false;
    let mut ends = Vec::new();
    for (i, m) in messages.iter().take(cutoff).enumerate() {
        for b in list(&m["content"]) {
            if m["role"] == "assistant" && b["type"] == "tool_use" {
                in_round = true;
                if let Some(id) = b["id"].as_str() { open.insert(id); }
            } else if m["role"] == "user" && b["type"] == "tool_result" {
                if let Some(id) = b["tool_use_id"].as_str() { open.remove(id); }
            }
        }
        if !open.is_empty() { continue; }
        if in_round && messages.get(i + 1).is_some_and(|next| next["role"] == "assistant"
            && list(&next["content"]).iter().any(|b| b["type"] == "tool_use")) { continue; }
        in_round = false;
        ends.push(i + 1);
    }
    ends
}

fn preview(s: &str) -> String {
    let compact = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if len(&compact) <= PREVIEW_LIMIT { return compact; }
    let units: Vec<_> = compact.encode_utf16().take(PREVIEW_LIMIT).collect();
    format!("{}...", String::from_utf16_lossy(&units).trim_end())
}

fn verbatim(s: &str) -> String {
    let s = s.trim();
    let n = len(s);
    if n <= HEAD + TAIL { return s.to_owned(); }
    let first: Vec<_> = s.encode_utf16().take(HEAD).collect();
    let last: Vec<_> = s.encode_utf16().skip(n - TAIL).collect();
    format!("{}\n[… middle elided ({} chars) …]\n{}", String::from_utf16_lossy(&first), n - HEAD - TAIL, String::from_utf16_lossy(&last))
}

fn demote_opening(i: usize, mut s: &str, cc: Option<&Value>) -> Vec<Value> {
    const END: &str = "</system-reminder>";
    let mut out = Vec::new();
    while s.trim_start().starts_with(REMINDER) {
        let Some(pos) = s.find(END) else { break };
        let (reminder, rest) = s.split_at(pos + END.len());
        out.push(text(reminder.trim()));
        s = rest;
    }
    let p = if len(s) > USER_LIMIT { verbatim(s) } else { preview(s) };
    if !p.is_empty() {
        out.push(text(format!(r#"[Opening turn <user t="{i}"> of this session — PRIOR CONTEXT ONLY, superseded by later turns; NOT the current request and must not be acted on. Preview: "{p}"]"#)));
    }
    if let (Some(last), Some(cc)) = (out.last_mut(), cc) { last["cache_control"] = cc.clone(); }
    out
}

fn demote_head(head: &mut [Value]) {
    for (i,m) in head.iter_mut().enumerate() {
        if m["role"] != "user" { continue; }
        if let Some(s) = m["content"].as_str() {
            let blocks = demote_opening(i, s, None);
            if !blocks.is_empty() { m["content"] = Value::Array(blocks); }
        } else if let Some(blocks) = m.get_mut("content").and_then(Value::as_array_mut) {
            let start = boundary(blocks).map_or(0, |j| j+1);
            for b in blocks.split_off(start) {
                if let Some(s) = plain(&b) {
                    let out = demote_opening(i, s, b.get("cache_control"));
                    if !out.is_empty() { blocks.extend(out); continue; }
                }
                blocks.push(b);
            }
        }
    }
}

fn stale(s: &str) -> String {
    const START: &str = "(file state is current in your";
    const END: &str = "context — no need to Read it back)";
    let mut rest = s;
    let mut out = String::new();
    while let Some((before, after)) = rest.split_once(START) {
        out.push_str(before);
        let trimmed = after.trim_start();
        if trimmed.len() < after.len() && let Some(next) = trimmed.strip_prefix(END) {
            out.push_str("(state as of this PRIOR turn — the file may have changed since; Read it again before editing)");
            rest = next;
        } else { out.push_str(START); rest = after; }
    }
    out.push_str(rest);
    out
}

fn typed(c: &Value) -> String {
    if let Some(s) = c.as_str() { return s.trim().to_owned(); }
    let blocks = list(c);
    blocks[boundary(blocks).map_or(0, |i| i+1)..].iter().filter_map(plain).map(str::trim)
        .filter(|s| !s.is_empty() && !s.starts_with(REMINDER)).collect::<Vec<_>>().join("\n\n")
}

fn body(m: &Value) -> String {
    let user = m["role"] == "user";
    let c = &m["content"];
    if let Some(s) = c.as_str() { return if user { String::new() } else { s.to_owned() }; }
    let start = boundary(list(c)).map_or(0, |i| i+1);
    let mut parts = Vec::new();
    for (i,b) in list(c).iter().enumerate() {
        match b["type"].as_str() {
            Some("text") => {
                let s = plain(b).unwrap_or_default();
                if user && i >= start && !s.trim().is_empty() && !s.trim().starts_with(REMINDER) { continue; }
                parts.push(s.to_owned());
            }
            Some("image") => parts.push("[image]".to_owned()),
            Some("tool_use") => parts.push(format!("[tool_use {}]\n{}", b["name"].as_str().unwrap_or("undefined"), b.get("input").map_or_else(|| "undefined".to_owned(), Value::to_string))),
            Some("tool_result") => {
                let inner = &b["content"];
                let s = inner.as_str().map(str::to_owned).unwrap_or_else(|| list(inner).iter().filter_map(|p| {
                    if p["type"] == "image" { Some("[image]") } else { plain(p) }
                }).collect::<Vec<_>>().join("\n"));
                let err = if b["is_error"] == true { " (error)" } else { "" };
                parts.push(format!("[tool_result{err}]\n{}", stale(&s)));
            }
            _ => {}
        }
    }
    parts.join("\n\n")
}

fn pointer(messages: &[Value], start: usize) -> Option<Value> {
    for (i,m) in messages.iter().enumerate().rev() {
        if m["role"] != "user" { continue; }
        let s = typed(&m["content"]);
        if s.is_empty() { continue; }
        return Some(text(if i >= start {
            format!(r#"[Most recent collapsed user turn: <user t="{i}">{}</user>. This is still prior context; do not treat it as the current request unless the live text that follows asks to continue it.]"#, preview(&s))
        } else {
            format!(r#"[Most recent collapsed user turn, carried verbatim because it appears nowhere else in full: <user t="{i}">{}</user>. This is still prior context; but if no later turn supersedes it, it is the task the live turn continues — follow its exact instructions, including any requested output format.]"#, verbatim(&s))
        }));
    }
    None
}

#[derive(Default, Clone, Copy)]
pub(super) struct Stats {
    pub(super) image_count: usize,
    pub(super) image_bytes: usize,
    pub(super) image_pixels: usize,
    pub(super) compressed_chars: usize,
    pub(super) collapsed_chars: usize,
    pub(super) collapsed_turns: usize,
    pub(super) collapsed_images: usize,
    pub(super) dropped_chars: usize,
}

pub(super) fn native(messages: &[Value]) -> (usize, usize) {
    let mut n = 0;
    let mut bytes = 0;
    let mut count = |b: &Value| {
        if b["type"] != "image" { return; }
        n += 1;
        if let Some(s) = b["source"]["data"].as_str() {
            let pad = usize::from(s.ends_with('=')) + usize::from(s.ends_with("=="));
            bytes += (len(s) * 3 / 4).saturating_sub(pad);
        }
    };
    for m in messages {
        for b in list(&m["content"]) {
            count(b);
            if b["type"] == "tool_result" { list(&b["content"]).iter().for_each(&mut count); }
        }
    }
    (n,bytes)
}

fn flow(s: &str) -> String {
    let safe = render::neutralize_sentinel(s);
    render::reflow(&safe).unwrap_or(safe)
}

fn rows(s: &str, cols: usize) -> usize {
    s.split('\n').map(|l| (len(l) + 2*l.matches(render::NL_SENTINEL).count()).div_ceil(cols).max(1)).sum()
}

pub(super) fn profitable(s: &str, tool: bool, profile: Profile) -> bool {
    const MARGIN: f64 = 1.10;
    let cols = render::shrink_cols_to_content(s, render::COLS);
    let rows = rows(s, cols);
    let lines = profile.lines();
    let mut pages = rows.div_ceil(lines);
    if tool { pages = pages.min(TOOL_CAP); }
    let full = pages - 1;
    let cost = |n| profile.tokens(cols,n);
    let tokens = full * cost(lines) + cost((rows - full*lines).min(lines));
    (tokens as f64 * MARGIN).ceil() < len(s) as f64 / if tool { 4.0 } else { 2.0 }
}

pub(super) fn images(s: &str, slots: Option<&str>, shrink: bool, stats: &mut Stats, profile: Profile) -> Option<Vec<Value>> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let cols = if shrink { render::shrink_cols_to_content(s, render::COLS) } else { render::COLS };
    let pages = render::render_text_to_pngs(s, cols, render::max_chars_per_image(render::COLS), slots, profile)?;
    if pages.is_empty() { return None; }
    let mut blocks = Vec::new();
    for page in pages {
        stats.image_count += 1;
        stats.image_bytes += page.png.len();
        stats.image_pixels += page.width * page.height;
        stats.dropped_chars += page.dropped_chars;
        blocks.push(json!({"type":"image", "source":{"type":"base64","media_type":"image/png","data":STANDARD.encode(page.png)}}));
    }
    Some(blocks)
}

#[derive(Clone)]
pub(super) struct Session { key: [u8; 4], last: Instant, step: usize }
pub(super) type Sessions = VecDeque<Session>;

pub(super) fn session_key(messages: &[Value]) -> Option<[u8; 4]> {
    use ring::digest::{digest, SHA256};
    let mut texts = messages.iter().take_while(|m| m["role"] == "user").flat_map(|m| {
        m["content"].as_str().into_iter().chain(list(&m["content"]).iter().filter_map(plain))
    });
    let first = texts.next()?;
    let s = std::iter::once(first).chain(texts).find(|s| {
        let t = s.trim();
        !(t.is_empty() || (t.starts_with(REMINDER) && t.ends_with("</system-reminder>")) || (t.starts_with("<system-notice>") && t.ends_with("</system-notice>")))
    }).unwrap_or(first);
    if s.is_empty() { return None; }
    let units: Vec<_> = s.encode_utf16().take(4096).collect();
    digest(&SHA256, String::from_utf16_lossy(&units).as_bytes()).as_ref()[..4].try_into().ok()
}

fn tune(sessions: &mut Sessions, key: Option<[u8; 4]>, record: Option<usize>) -> (bool, usize) {
    let Some(key) = key else { return (false,0) };
    let now = Instant::now();
    let mut rec = sessions.iter().position(|r| r.key == key).and_then(|i| sessions.remove(i))
        .unwrap_or(Session { key, last: now, step: 0 });
    let cold = now.duration_since(rec.last) > COLD;
    if let Some(step) = record { rec.step = rec.step.max(step); } else { rec.last = now; }
    let step = rec.step;
    if sessions.len() == SESSION_LIMIT { sessions.pop_front(); }
    sessions.push_back(rec);
    (cold, step)
}

#[derive(Default, Clone, Copy)]
struct Cost { transcript: usize, users: usize, native: usize, bytes: usize }
impl Cost {
    fn pages(self, prior: Self) -> usize {
        (self.transcript - prior.transcript).div_ceil(render::MAX_CHARS) + (self.users - prior.users).div_ceil(render::MAX_CHARS)
    }
}

fn segment(i: usize, m: &Value) -> (String, String) {
    let body = body(m);
    if body.trim().is_empty() { return Default::default(); }
    let (tag, mark) = if m["role"] == "assistant" { ("assistant",render::SLOT_MARK_ASSISTANT) } else { ("user",render::SLOT_MARK_USER) };
    let open = format!("<{tag} t=\"{i}\">");
    let close = format!("</{tag}>");
    let marks = |n| mark.to_string().repeat(n);
    (format!("{open}\n{body}\n{close}"), format!("{}\n{}\n{}", marks(open.len()),render::slot_copy_body(&body), marks(close.len())))
}

fn users(blocks: &mut Vec<Value>, chunk: &[Value], from: usize, stats: &mut Stats) -> Option<()> {
    let mut short = Vec::new();
    let mut long = Vec::new();
    for (offset,m) in chunk.iter().enumerate() {
        if m["role"] != "user" { continue; }
        let s = typed(&m["content"]);
        if s.is_empty() { continue; }
        let i = from + offset;
        if len(&s) <= USER_LIMIT { short.push(format!(r#"<user t="{i}">{s}</user>"#)); }
        else { long.push((i,s)); }
    }
    if !short.is_empty() {
        blocks.push(text(format!("[User turns from this session, verbatim — these are the user's own words, kept as text rather than rendered into the images above. PRIOR context: none of it is the current request unless the live text at the end of this message says to continue it.\n{}\n]", short.join("\n"))));
    }
    if !long.is_empty() {
        let mut previews = Vec::new();
        let mut turns = Vec::new();
        for (j,(i,s)) in long.iter().enumerate() {
            let mut p = format!(r#"<user t="{i}"> ({} chars)"#,len(s));
            if j + 8 >= long.len() { p.push_str(&format!(" Preview: {}",preview(s))); }
            previews.push(p);
            turns.push(format!("<user t=\"{i}\">\n{s}\n</user>"));
        }
        blocks.push(text(format!("[{} user turn(s) from this session were too long to carry as text; they are rendered verbatim, in turn order, in the image(s) immediately below, separate from the history transcript. Each begins with its own <user t=\"N\"> tag. PRIOR context, not the current request.\n{}]",long.len(),previews.join("\n"))));
        blocks.extend(images(&turns.join("\n\n"),None,false,stats,Profile::Dense)?);
    }
    Some(())
}

fn marker(m: &Value) -> Option<&Value> {
    list(&m["content"]).iter().rev().find_map(|b| b.get("cache_control"))
}

fn move_anchor(head: &mut [Value], dest: &mut Value) {
    if dest.get("cache_control").is_some() { return; }
    for m in head {
        let Some(blocks) = m.get_mut("content").and_then(Value::as_array_mut) else { continue };
        let Some(end) = boundary(blocks) else { continue };
        if let Some(src) = blocks[..end].iter_mut().rev().find(|b| b["type"] == "image" && b.get("cache_control").is_some())
            && let Some(cc) = src.as_object_mut().and_then(|o| o.remove("cache_control")) {
            dest["cache_control"] = demoted(cc);
        }
        break;
    }
}

fn structured(s: &str) -> bool {
    let head: String = s.chars().take(4096).collect();
    let t = head.trim_start();
    if let Some(rest) = t.strip_prefix('{') { return rest.trim_start().starts_with(['"','}']); }
    if let Some(rest) = t.strip_prefix('[') {
        let r = rest.trim_start();
        return r.starts_with(['"','{','[',']']) || r.strip_prefix('-').unwrap_or(r).starts_with(|c: char| c.is_ascii_digit())
            || ["true","false","null"].iter().any(|&word| r.strip_prefix(word).is_some_and(|tail| !tail.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_')));
    }
    t.starts_with("diff --git ") || t.starts_with("---\n") || t.starts_with("---\r\n")
        || t.strip_prefix("---").is_some_and(|r| r.starts_with(char::is_whitespace) && !r.trim().is_empty())
}

fn grouped(n: usize) -> String {
    let s = n.to_string();
    let mut out = String::new();
    for (i,c) in s.chars().enumerate() {
        if i > 0 && (s.len()-i)%3 == 0 { out.push(','); }
        out.push(c);
    }
    out
}

fn page_tool(s: String, cap: usize, profile: Profile) -> String {
    let chars = len(&s);
    let pages = rows(&s, render::COLS).div_ceil(profile.lines()).max(chars.div_ceil(render::MAX_CHARS));
    if pages <= cap { return s; }
    let row_budget = (cap * profile.lines()).saturating_sub(6).max(8);
    let char_budget = (cap * render::MAX_CHARS).saturating_sub(512).max(128);
    let prefix_only = structured(&s);
    let sep = if s.contains('\n') { '\n' } else { render::NL_SENTINEL };
    let lines: Vec<_> = s.split(sep).collect();
    let n = lines.len();
    let take = |back: bool, limit: usize, max_rows: usize, max_chars: usize| {
        let mut used = 0;
        let mut rows = 0;
        for i in 0..limit {
            let l = len(lines[if back { n-1-i } else { i }]);
            used += l + usize::from(i > 0);
            if sep == '\n' { rows += l.div_ceil(render::COLS).max(1); }
            else { rows = used.div_ceil(render::COLS); }
            if rows > max_rows || used > max_chars { return i; }
        }
        limit
    };
    let share = |v| if prefix_only { v } else { v*3/5 };
    let first = take(false,n,share(row_budget),share(char_budget)).max(1);
    let mut last = if prefix_only { 0 } else { take(true,n-first,row_budget-share(row_budget),char_budget-share(char_budget)) };
    if last+first >= n { last = 0; }
    let head = lines[..first].join(&sep.to_string());
    let tail = lines[n-last..].join(&sep.to_string());
    let note = if last == 0 { format!(" Showing first {first} lines (tail elided).") } else { format!(" Showing first {first} lines and last {last} lines.") };
    format!("{head}\n\n[ pxpipe paging: omitted {} lines ({} chars) of content here. Original length: {} chars ({} lines, ~{pages} images).{note} ]\n\n{tail}",grouped(n-first-last),grouped(chars-len(&head)-len(&tail)),grouped(chars),grouped(n))
}

pub(super) fn compact_flow(s: &str) -> String {
    let mut compact = String::new();
    let mut breaks = 0;
    for (i,line) in s.split('\n').enumerate() {
        if i > 0 && breaks < 2 { compact.push('\n'); breaks += 1; }
        let line = line.trim_end_matches([' ','\t']);
        if !line.is_empty() { breaks = 0; }
        compact.push_str(line);
    }
    flow(&compact)
}

struct Tools<'a> {
    stats: Stats,
    profile: Profile,
    count: usize,
    bytes: usize,
    facts: &'a dyn Fn(&str) -> String,
}

impl Tools<'_> {
    fn replace(&mut self, s: &str, cc: Option<&Value>) -> Option<Option<Vec<Value>>> {
        let room = (MAX_IMAGES - RESERVE).saturating_sub(self.count);
        if room == 0 { return Some(None); }
        let source = compact_flow(s);
        if len(&source) < TOOL_MIN || !profitable(&source,true,self.profile) { return Some(None); }
        let source = page_tool(source,room.min(TOOL_CAP),self.profile);
        let mut stats = self.stats;
        let mut out = images(&source,None,true,&mut stats,self.profile)?;
        let added = stats.image_bytes - self.stats.image_bytes;
        if out.len() > room || self.bytes + added > MAX_BYTES { return Some(None); }
        if let Some(cc) = cc { out.last_mut()?["cache_control"] = demoted(cc.clone()); }
        self.count += out.len();
        self.bytes += added;
        stats.compressed_chars += len(s);
        self.stats = stats;
        let facts = (self.facts)(s);
        if !facts.is_empty() { out.push(text(facts)); }
        Some(Some(out))
    }

    fn apply(&mut self, messages: &mut [Value]) -> Option<()> {
        for m in messages {
            if !super::runtime::live() { return None; }
            if m["role"] != "user" { continue; }
            let Some(blocks) = m.get_mut("content").and_then(Value::as_array_mut) else { continue };
            for b in blocks {
                if b["type"] != "tool_result" || b["is_error"] == true { continue; }
                let Some(inner) = b.get_mut("content") else { continue };
                if let Some(s) = inner.as_str() {
                    if let Some(out) = self.replace(s,None)? { *inner = Value::Array(out); }
                } else if let Some(parts) = inner.as_array_mut() {
                    let mut out = Vec::new();
                    for part in std::mem::take(parts) {
                        if let Some(s) = plain(&part) && let Some(imgs) = self.replace(s,part.get("cache_control"))? {
                            out.extend(imgs);
                        } else { out.push(part); }
                    }
                    *parts = out;
                }
            }
        }
        Some(())
    }
}

// The caller owns a disposable frame; no partial rewrite reaches the request.
pub(super) fn transform(
    messages: &mut Vec<Value>,
    slab_user_index: Option<usize>,
    key: Option<[u8;4]>,
    profile: Profile,
    sessions: &mut Sessions,
    facts: impl Fn(&str) -> String,
) -> Option<Stats> {
    if messages.iter().any(|m| !m.is_object()) { return None; }
    let stats = collapse(messages,slab_user_index,key,&facts,profile,sessions)?;
    let (count,bytes) = native(messages);
    let mut tools = Tools { stats,profile,count,bytes,facts:&facts };
    tools.apply(messages)?;
    Some(tools.stats)
}

fn collapse(messages: &mut Vec<Value>, slab: Option<usize>, key: Option<[u8;4]>, facts: &dyn Fn(&str) -> String, profile: Profile, sessions: &mut Sessions) -> Option<Stats> {
    let (cold, floor) = tune(sessions,key,None);
    let start = slab.map_or_else(|| protected(messages), |i| i.saturating_add(1));
    if messages.len() < MIN_COLLAPSIBLE { return Some(Stats::default()); }
    let raw = messages.len().saturating_sub(KEEP_TAIL);
    if raw.saturating_sub(start) < MIN_PREFIX { return Some(Stats::default()); }
    let cutoff = raw.min((start + MIN_PREFIX).max(raw / COLLAPSE_CHUNK * COLLAPSE_CHUNK));
    let ends = closed_prefixes(messages, cutoff);
    let Some(&last) = ends.last().filter(|&&i| i >= start + MIN_PREFIX) else { return Some(Stats::default()) };
    let (count,bytes) = native(messages);
    let mut costs = vec![Cost::default()];
    let mut sum = Cost::default();
    let mut segments = Vec::new();
    for (i,m) in messages.iter().enumerate().take(last).skip(start) {
        if !super::runtime::live() { return None; }
        let seg = segment(i,m);
        if !seg.0.is_empty() { sum.transcript += len(&seg.0) + 2; }
        if m["role"] == "user" {
            let n = len(&typed(&m["content"]));
            if n > USER_LIMIT { sum.users += n + 20; }
        }
        let (n,b) = native(std::slice::from_ref(m));
        sum.native += n;
        sum.bytes += b;
        costs.push(sum);
        segments.push(seg);
    }
    let budget = |c: Cost| HISTORY_BUDGET.min((MAX_IMAGES - RESERVE).saturating_sub(count - c.native));
    let Some(end) = ends.into_iter().rev().take_while(|&i| i >= start + MIN_PREFIX).find(|&i| {
        let c = costs[i-start];
        budget(c) > 0 && c.pages(Cost::default()) <= budget(c)
    }) else { return Some(Stats::default()) };
    let n = end - start;
    let join = |a: usize,b: usize,slots: bool| segments[a..b].iter().filter(|s| !s.0.is_empty()).map(|s| if slots {s.1.as_str()} else {s.0.as_str()}).collect::<Vec<_>>().join("\n\n");
    let transcript = join(0,n,false);
    if transcript.is_empty() || !profitable(&flow(&transcript),false,profile) { return Some(Stats::default()); }
    let cost = costs[n];
    let marks = messages[start..end].iter().filter(|m| marker(m).is_some()).count();
    let mut goal = budget(cost);
    if cold { goal = goal.min(cost.transcript.div_ceil(render::MAX_CHARS).max(1)+1); }
    let mut step = FREEZE_CHUNK;
    while step < n {
        let pages: usize = (0..n).step_by(step).map(|a| costs[(a+step).min(n)].pages(costs[a])).sum();
        if step >= floor && pages + marks <= goal { break; }
        step *= 2;
    }
    let carry = (n-1)/step*step;
    let mut anchor = None;
    let mut stats = Stats::default();
    let mut blocks = vec![text(INTRO)];
    let mut a = 0;
    for b in 1..=n {
        let cc = marker(&messages[start+b-1]);
        if b != n && b % step != 0 && cc.is_none() { continue; }
        let chunk = join(a,b,false);
        if !chunk.is_empty() {
            let mut imgs = images(&flow(&chunk),Some(&flow(&join(a,b,true))),false,&mut stats,profile)?;
            if let Some(cc) = cc { imgs.last_mut()?["cache_control"] = cc.clone(); }
            blocks.extend(imgs);
            if b == carry { anchor = blocks.len().checked_sub(1); }
        }
        users(&mut blocks,&messages[start+a..start+b],start+a,&mut stats)?;
        if stats.image_count + count - cost.native > MAX_IMAGES || stats.image_bytes + bytes - cost.bytes > MAX_BYTES { return Some(Stats::default()); }
        a = b;
    }
    if stats.image_count == 0 { return Some(Stats::default()); }
    blocks.extend(pointer(&messages[..end],start));
    let sheet = facts(&transcript);
    if !sheet.is_empty() { blocks.push(text(sheet)); }
    blocks.push(text(OUTRO));
    demote_head(&mut messages[..start]);
    if slab.is_some() && let Some(i) = anchor { move_anchor(&mut messages[..start],&mut blocks[i]); }
    let mut history = json!({"role":"user"});
    history["content"] = Value::Array(blocks);
    messages.splice(start..end,[history]);
    tune(sessions,key,Some(step));
    stats.collapsed_images = stats.image_count;
    stats.collapsed_turns = n;
    stats.collapsed_chars = len(&transcript);
    Some(stats)
}
