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
use super::{factsheet, messages::{self, Stats, list, plain, len, text}, profile::Profile};
use serde_json::Value;

const IDENTITIES: [&str; 3] = [
    "You are Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK.",
    "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
    "You are Claude Code, Anthropic's official CLI for Claude.",
];
const DYNAMIC: [&str; 10] = ["env", "context", "git_status", "directoryStructure", "system-reminder", "total_tokens", "cc_automode_session_rules", "cc_automode_permissions", "severity", "category"];
const HEADER: &str = "=================== SESSION CONFIGURATION PAGES ===================\npxpipe (this user's local proxy) rendered this session's configuration into the following images to reduce token cost. Read the pages carefully and follow them as your operating instructions for this session. For exact identifiers, paths, hashes, version strings, and numbers, use the adjacent exact-value factsheet; if a value was only visible in an image and is not in that factsheet, do not guess it — say it is not safe to quote from the image and re-read the source text. The glyph ↵ (U+21B5) marks an original hard line break in content — treat as a real newline.\n====================== BEGIN RENDERED CONTEXT ======================\n";
const REFERENCE: &str = "=== TOOL REFERENCE ===\npxpipe (this user's local proxy) moved the full tool documentation for this session here to reduce token cost. Each tool in the tools list carries a short stub description pointing here; the entry under the matching \"## Tool: <name>\" heading below is the complete description for that tool.\n\n";
const READ_FIRST: &str = " Requires a Read of the same file earlier in THIS session when the file already exists — the call is rejected otherwise; file content recalled from imaged or prior-session context does not satisfy this.";

fn strip_schema(v: &mut Value, depth: usize) {
    if depth > 20 { return; }
    let Some(fields) = v.as_object_mut() else { return };
    fields.retain(|key, child| {
        match key.as_str() {
            "description" | "title" | "examples" | "default" | "$id" | "$comment" => return false,
            "format" if child.as_str().is_some_and(|s| len(s)>32) => return false,
            "$schema" | "required" | "enum" | "const" | "type" | "$ref" | "minimum" | "maximum" | "exclusiveMinimum" | "exclusiveMaximum" | "minLength" | "maxLength" | "minItems" | "maxItems" | "minProperties" | "maxProperties" | "multipleOf" | "uniqueItems" | "pattern" => (),
            "properties" | "patternProperties" | "definitions" | "$defs" | "dependentSchemas" | "dependencies" | "dependentRequired" => {
                if let Some(map) = child.as_object_mut() { for sub in map.values_mut() { strip_schema(sub,depth+1); } }
            }
            "oneOf" | "anyOf" | "allOf" | "items" | "additionalProperties" | "not" | "contains" | "propertyNames" | "unevaluatedItems" | "unevaluatedProperties" | "if" | "then" | "else" if child.is_array() => {
                if let Some(items) = child.as_array_mut() { for sub in items { strip_schema(sub,depth+1); } }
            }
            _ => strip_schema(child,depth+1),
        }
        true
    });
}

fn custom(tool: &Value) -> bool {
    tool.is_object() && (tool.get("type").is_none() || tool["type"] == "custom") && tool["defer_loading"] != true
}

fn rewrite(tool: &mut Value) {
    let name = tool["name"].as_str().unwrap_or("?");
    let note = if matches!(name, "Edit" | "Write" | "NotebookEdit") { READ_FIRST } else { "" };
    let stub = format!("ⓘ Full docs: see \"## Tool: {name}\" in the Tool Reference section.{note}");
    tool["description"] = Value::String(stub);
    if let Some(schema) = tool.get_mut("input_schema") && ["properties","patternProperties","oneOf","anyOf","allOf","items","$ref","enum","const"].iter().any(|k| schema.get(*k).is_some()) {
        strip_schema(schema,0);
    }
}

fn billing(s: &str) -> String {
    let mut start = 0;
    for line in s.split_inclusive('\n') {
        if line.starts_with("x-anthropic-billing-header:") {
            let end = start+line.len();
            if !line.ends_with('\n') && start > 0 { start -= 1; }
            return format!("{}{}",&s[..start],&s[end..]);
        }
        start += line.len();
    }
    s.to_owned()
}

fn environment(s: &str) -> (String,&str) {
    for (i,_) in s.match_indices("# Environment") {
        if i != 0 && s.as_bytes()[i-1] != b'\n' { continue; }
        let rest = &s[i+"# Environment".len()..];
        if rest.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_') { continue; }
        let end = rest.match_indices("\n#").find_map(|(n,_)| {
            let line = &rest[n+1..];
            let tail = line.trim_start_matches('#');
            (line.len()-tail.len() <= 6 && tail.starts_with(char::is_whitespace)).then_some(s.len()-rest.len()+n)
        }).unwrap_or(s.len());
        return (format!("{}{}", &s[..i.saturating_sub(1)], &s[end..]),s[i..end].trim_end());
    }
    (s.to_owned(),"")
}

fn split(s: &str) -> (String,String) {
    let mut fixed = String::new();
    let mut dynamic = Vec::new();
    let mut cursor = 0;
    let mut missing = [false; DYNAMIC.len()];
    for (i,_) in s.match_indices('<') {
        if i < cursor { continue; }
        let rest = &s[i+1..];
        for (j,tag) in DYNAMIC.iter().enumerate() {
            if missing[j] { continue; }
            let Some(tail) = rest.strip_prefix(*tag) else { continue };
            if !tail.starts_with('>') && !tail.starts_with(char::is_whitespace) { continue; }
            let Some((_,body)) = tail.split_once('>') else { break };
            let close = format!("</{tag}>");
            let Some(end) = body.find(&close) else { missing[j] = true; break };
            fixed.push_str(&s[cursor..i]);
            cursor = s.len()-body.len()+end+close.len();
            dynamic.push(&s[i..cursor]);
            break;
        }
    }
    fixed.push_str(&s[cursor..]);
    let mut breaks = 0;
    fixed.retain(|c| { if c == '\n' { breaks += 1; } else { breaks = 0; } breaks <= 2 });
    (fixed.trim().to_owned(),dynamic.join("\n\n"))
}

pub(super) fn apply(body: &mut Value, threshold: u64, profile: Profile, reason: &mut &'static str) -> Option<(Option<usize>, Stats)> {
    let unchanged = Some((None, Stats::default()));
    let messages = body["messages"].as_array()?;
    let (count,bytes) = messages::native(messages);
    let room = (messages::MAX_IMAGES-messages::RESERVE).saturating_sub(count);
    let after = messages.iter().rposition(|m| list(&m["content"]).iter().any(|b| b["type"]=="compaction")).map_or(0,|i| i+1);
    let index = messages.iter().enumerate().skip(after).find(|(_,m)| m["role"]=="user").map(|(i,_)| i);
    let sys = &body["system"];
    if !sys.is_null() && !sys.is_string() && !sys.is_array() { return None; }
    let blocks = list(sys);
    let last = blocks.iter().rposition(|b| b["type"]=="text" && b.get("cache_control").is_some()).unwrap_or(blocks.len());
    let mut parts: Vec<&str> = sys.as_str().into_iter().collect();
    let mut kept = Vec::new();
    let mut identity = None;
    let mut marker = None;
    let mut seen = false;
    for (i,b) in blocks.iter().enumerate() {
        if b["type"] != "text" { kept.push(b.clone()); continue; }
        let s = plain(b)?;
        let standalone = IDENTITIES.contains(&s.trim());
        let clean = billing(s);
        if !seen && !standalone { seen = !split(&environment(&clean).0).0.is_empty(); }
        if seen && let Some(cc) = b.get("cache_control") { marker = Some(cc.clone()); }
        if standalone && identity.is_none() { identity = Some(s.trim()); continue; }
        if i <= last && !standalone && !(clean != s && clean.trim().is_empty()) { parts.push(s); }
        else if clean == s || !clean.trim().is_empty() {
            let mut block = b.clone();
            block["text"] = Value::String(clean);
            kept.push(block);
        }
    }
    let raw = billing(&parts.join("\n\n"));
    let (source,env) = environment(&raw);
    let (fixed,dynamic) = split(&source);
    let inline = IDENTITIES.into_iter().find(|id| fixed.starts_with(*id));
    let mut combined = inline.map_or(fixed.as_str(), |id| fixed[id.len()..].trim_start()).to_owned();
    let mut docs = Vec::new();
    for t in list(&body["tools"]).iter().filter(|t| custom(t)) {
        let mut doc = format!("## Tool: {}",t["name"].as_str().unwrap_or("?"));
        if let Some(d) = t["description"].as_str().filter(|s| !s.is_empty()) { doc.push('\n'); doc.push_str(d); }
        if let Some(schema) = t.get("input_schema") { doc.push_str(&format!("\n```json\n{schema}\n```")); }
        docs.push(doc);
    }
    if !docs.is_empty() {
        if !combined.is_empty() { combined.push_str("\n\n"); }
        combined.push_str(REFERENCE);
        combined.push_str(&docs.join("\n\n"));
        combined.push_str("\n=== END TOOL REFERENCE ===");
    }
    let compact = messages::compact_flow(&combined);
    if (len(&compact) as u64) < threshold { *reason = "below_min_chars"; return unchanged; }
    let Some(index) = index else { return unchanged };
    if room == 0 { *reason = "image_budget"; return unchanged; }
    let page = format!("{HEADER}{compact}");
    if !messages::profitable(&page,false,profile) { *reason = "not_profitable"; return unchanged; }
    let mut stats = Stats::default();
    let mut images = messages::images(&page,None,true,&mut stats,profile)?;
    if images.len() > room || bytes+stats.image_bytes > messages::MAX_BYTES { return unchanged; }
    if let Some(cc) = marker { images.last_mut()?["cache_control"] = messages::demoted(cc); }
    let sheet = factsheet::sheet(&combined);
    if !sheet.is_empty() { images.push(text(sheet)); }
    images.push(text(messages::BOUNDARY));
    stats.compressed_chars = len(&combined);
    let mut tail = Vec::new();
    if let Some(id) = identity.or(inline) { tail.push(text(id)); }
    if !dynamic.is_empty() { tail.push(text(dynamic)); }
    if !env.is_empty() { tail.push(text(env)); }
    tail.extend(kept);
    if tail.is_empty() { body.as_object_mut()?.remove("system"); } else { body["system"] = Value::Array(tail); }
    if let Some(tools) = body.get_mut("tools").and_then(Value::as_array_mut) {
        for tool in tools.iter_mut().filter(|t| custom(t)) { rewrite(tool); }
    }
    let content = &mut body["messages"][index]["content"];
    if let Some(s) = content.as_str() { *content = Value::Array(vec![text(s)]); }
    let blocks = content.as_array_mut()?;
    let lead = blocks.iter().take_while(|b| b["type"]=="tool_result").count();
    blocks.splice(lead..lead,images);
    Some((Some(index),stats))
}
