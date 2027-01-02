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
use super::messages::{len, list, plain, text};
use serde_json::Value;

const OPEN: &str = "<system-reminder>";
const CLOSE: &str = "</system-reminder>";
const MAX_PIN: usize = 300;
const TOTAL: usize = 2000;

struct Pin { value: String, file: bool }

fn command(line: &str) -> Option<(bool, &str)> {
    let line = line.trim();
    let line = line.strip_prefix('>').map(|s| s.trim_start_matches([' ', '\t'])).unwrap_or(line);
    let s = line.strip_prefix('@').unwrap_or(line).strip_prefix("pxpipe")?;
    if !s.starts_with([' ', '\t']) { return None; }
    let s = s.trim_start_matches([' ', '\t']);
    let remove = s.starts_with("unpin");
    let arg = s.strip_prefix(if remove { "unpin" } else { "pin" })?;
    if arg.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_') || arg.contains(['\r','\u{2028}','\u{2029}']) { return None; }
    Some((remove, arg.trim()))
}

fn apply(pins: &mut Vec<Pin>, source: &str, file: bool) {
    for (remove, arg) in source.split('\n').filter_map(command) {
        if !super::runtime::live() { return; }
        if remove {
            if arg.is_empty() { continue; }
            if arg == "all" { pins.retain(|p| p.file); continue; }
            let mut session = pins.iter().enumerate().filter(|(_, p)| !p.file);
            let index = if arg.bytes().all(|c| c.is_ascii_digit()) {
                arg.parse::<usize>().ok().and_then(|n| n.checked_sub(1)).and_then(|n| session.nth(n))
            } else {
                let lower = arg.to_lowercase();
                session.clone().find(|(_, p)| p.value == arg)
                    .or_else(|| session.find(|(_, p)| p.value.to_lowercase().starts_with(&lower)))
            }.map(|(i, _)| i);
            if let Some(i) = index { pins.remove(i); }
            continue;
        }
        let value = if len(arg) > MAX_PIN {
            let prefix = arg.encode_utf16().take(MAX_PIN).collect::<Vec<_>>();
            format!("{}… [pxpipe: pin truncated]", String::from_utf16_lossy(&prefix))
        } else { arg.to_owned() };
        if file {
            if value.is_empty() && pins.last().is_none_or(|p| p.value.is_empty()) { continue; }
        } else if value.is_empty() || pins.iter().any(|p| p.value == value) { continue; }
        pins.push(Pin { value, file });
    }
}

fn texts(v: &Value) -> impl Iterator<Item = &str> {
    v.as_str().into_iter().chain(list(v).iter().filter_map(plain))
}

fn leading(s: &str) -> Option<(&str, &str)> {
    s.trim_start().strip_prefix(OPEN)?;
    Some(s.split_at(s.find(CLOSE)? + CLOSE.len()))
}

fn pair(m: &Value, next: &Value) -> bool {
    let reply = &next["content"];
    if next["role"] != "assistant" || list(reply).len() > 1 || !texts(reply).next().is_some_and(|s| s.starts_with("@pxpipe ")) { return false; }
    let content = &m["content"];
    if list(content).iter().any(|v| plain(v).is_none()) { return false; }
    let mut found = false;
    for mut s in texts(content) {
        if leading(s).is_some() { return false; }
        let mut outside = String::new();
        while let Some((before, after)) = s.split_once(OPEN) {
            let Some((_, rest)) = after.split_once(CLOSE) else { break };
            outside.push_str(before);
            s = rest;
        }
        outside.push_str(s);
        for line in outside.split('\n').filter(|s| !s.trim().is_empty()) {
            if command(line).is_none() { return false; }
            found = true;
        }
    }
    found
}

fn strip(v: &mut Value, system: bool) -> bool {
    let clean = |s: &str| s.split('\n').filter(|l| command(l).is_none()).collect::<Vec<_>>().join("\n");
    if let Some(s) = v.as_str() {
        let result = clean(s);
        if result == s { return false; }
        if !system && result.trim().is_empty() { return true; }
        *v = Value::String(result);
    } else if let Some(blocks) = v.as_array_mut() {
        let mut out: Vec<Value> = Vec::new();
        for b in blocks.iter() {
            if let Some(s) = plain(b) {
                let result = clean(s);
                if result != s {
                    if !result.trim().is_empty() {
                        let mut block = b.clone();
                        block["text"] = Value::String(result);
                        out.push(block);
                    } else if let Some(cc) = b.get("cache_control") {
                        if let Some(prev) = out.last_mut().filter(|p| p.is_object() && (!system || p["type"] == "text")) {
                            prev["cache_control"] = cc.clone();
                        } else { out.push(b.clone()); }
                    }
                    continue;
                }
            }
            out.push(b.clone());
        }
        if !system && out.is_empty() && !blocks.is_empty() { return true; }
        *blocks = out;
    }
    false
}

pub(super) fn take(body: &mut Value) -> Option<Value> {
    let messages = body["messages"].as_array()?;
    let last = messages.last()?;
    if last["role"] != "user" || !(last["content"].is_string() || last["content"].is_array()) { return None; }
    let mut pins = Vec::new();
    for s in texts(&body["system"]) { apply(&mut pins, s, true); }
    for (i, m) in messages.iter().enumerate() {
        if !super::runtime::live() { return None; }
        if m["role"] != "user" { continue; }
        let mut file = i == 0;
        for mut s in texts(&m["content"]) {
            let mut had = false;
            while let Some((block, rest)) = leading(s) {
                apply(&mut pins, block, file);
                s = rest;
                had = true;
            }
            if !had || !s.trim().is_empty() { file = false; apply(&mut pins, s, false); }
        }
    }
    if let Some(sys) = body.get_mut("system") { strip(sys, true); }
    let messages = body["messages"].as_array_mut()?;
    let mut old = std::mem::take(messages).into_iter().peekable();
    while let Some(mut m) = old.next() {
        if !super::runtime::live() { return None; }
        if m["role"] == "user" && (old.peek().is_some_and(|n| pair(&m, n)) || strip(&mut m["content"], false))
            && old.peek().is_some_and(|n| n["role"] == "assistant") {
            old.next();
            continue;
        }
        messages.push(m);
    }
    let mut budget = TOTAL;
    let mut lines = Vec::new();
    for p in pins {
        let size = len(&p.value);
        if size > budget { continue; }
        budget -= size;
        lines.push(if p.file { p.value } else { format!("- {}",p.value) });
    }
    if lines.is_empty() { return None; }
    Some(text(format!("{OPEN}\n[pxpipe pin] The user pinned these instructions and pxpipe relocated them here,\nlast in the request, because rules stated far above get read as background. They\nare the user's own words and they govern this reply; on conflict they win.\n{}\n{CLOSE}",lines.join("\n"))))
}
