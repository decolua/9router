mod prompts;
pub(crate) use prompts::inject_prompts;

use serde_json::Value;
use std::collections::HashMap;

// Measure serialized bytes without allocating another copy of the conversation.
#[derive(Debug)]
pub(crate) struct HeadroomSize {
    pub body_bytes: usize,
    pub message_bytes: usize,
    pub tool_schema_bytes: usize,
}

pub(crate) fn headroom_size(body: &Value) -> Option<HeadroomSize> {
    struct Counter(usize);
    impl std::io::Write for Counter {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0 += bytes.len();
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    fn size(value: &Value) -> Option<usize> {
        let mut counter = Counter(0);
        serde_json::to_writer(&mut counter, value).ok()?;
        Some(counter.0)
    }
    let messages = ["/messages", "/input", "/params/messages", "/request/contents", "/contents"]
        .into_iter().filter_map(|path| body.pointer(path)).find(|v| v.is_array())?;
    let tools = ["/tools", "/params/tools", "/request/tools"]
        .into_iter().filter_map(|path| body.pointer(path)).find(|v| !v.is_null());
    Some(HeadroomSize {
        body_bytes: size(body)?,
        message_bytes: size(messages)?,
        tool_schema_bytes: tools.map_or(Some(0), size)?,
    })
}

const MIN_COMPRESS_SIZE: usize = 500;
const RAW_CAP: usize = 10 * 1024 * 1024;
const READ_TOOLS: &[&str] = &[
    "read",
    "read_file",
    "readfile",
    "read_file_v2",
    "view",
    "view_file",
];

fn strip_ansi(text: &str) -> Option<String> {
    let mut chars = text.chars().peekable();
    let mut out = String::with_capacity(text.len());
    while let Some(c) = chars.next() {
        match (c, chars.peek().copied()) {
            ('\x1b', Some('[')) => {
                chars.next();
                while chars.next_if(|c| ('0'..='?').contains(c)).is_some() {}
                while chars.next_if(|c| (' '..='/').contains(c)).is_some() {}
                if !('@'..='~').contains(&chars.next()?) {
                    return None;
                }
            }
            ('\x1b', Some(']')) => {
                chars.next();
                loop {
                    let next = chars.next()?;
                    if next == '\x07' || (next == '\x1b' && chars.next_if_eq(&'\\').is_some()) {
                        break;
                    }
                }
            }
            _ => out.push(c),
        }
    }
    Some(out)
}

const DETECT_WINDOW: usize = 1024;

fn nonempty(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.trim().is_empty())
}

pub(crate) fn failed(item: &Value) -> bool {
    item["is_error"] == true
        || item["isError"] == true
        || !item["error"].is_null() && item["error"] != false
        || item["status"].as_str().is_some_and(|s| {
            ["error", "failed", "failure"]
                .iter()
                .any(|v| s.eq_ignore_ascii_case(v))
        })
}

fn reader(name: &str) -> bool {
    READ_TOOLS
        .iter()
        .any(|n| n.eq_ignore_ascii_case(name.trim()))
}

#[derive(Default)]
struct Calls(HashMap<String, Option<String>>);

impl Calls {
    fn record(&mut self, id: &Value, name: &Value, call: &Value) {
        if let Some(id) = nonempty(id) {
            // Reused IDs are safe only when every call names the same non-reader.
            let tool = nonempty(name).filter(|name| !failed(call) && !reader(name));
            self.0
                .entry(id.to_owned())
                .and_modify(|prior| {
                    if prior.as_deref() != tool {
                        *prior = None;
                    }
                })
                .or_insert_with(|| tool.map(str::to_owned));
        }
    }

    fn collect(&mut self, msg: &Value) {
        for call in msg["tool_calls"].as_array().into_iter().flatten() {
            self.record(&call["id"], &call["function"]["name"], call);
        }
        for part in msg["content"].as_array().into_iter().flatten() {
            if part["type"] == "tool_use" {
                self.record(&part["id"], &part["name"], part);
            }
        }
        if msg["type"] == "function_call" {
            self.record(&msg["call_id"], &msg["name"], msg);
        }
        for call in msg["assistantResponseMessage"]["toolUses"]
            .as_array()
            .into_iter()
            .flatten()
        {
            self.record(&call["toolUseId"], &call["name"], call);
        }
    }

    fn result(&self, result: &mut Value, id: &str, field: &str, kind: Option<&str>) {
        let tool = nonempty(&result[id]).and_then(|id| self.0.get(id));
        if failed(result) || tool.is_some_and(Option::is_none) || nonempty(&result["name"]).is_some_and(reader) {
            return;
        }
        let replace = |s: &mut String| {
            if let Some(out) = compress_text(s, tool.is_some()) {
                *s = out;
            }
        };
        match result.get_mut(field) {
            Some(Value::String(s)) if kind.is_some() => replace(s),
            Some(Value::Array(parts)) if !parts.iter().any(failed) => {
                for part in parts {
                    if kind.is_none_or(|k| part["type"] == k)
                        && let Some(Value::String(s)) = part.get_mut("text")
                    {
                        replace(s);
                    }
                }
            }
            _ => (),
        }
    }

    fn message(&self, msg: &mut Value) {
        if failed(msg) {
            return;
        }
        if msg["type"] == "function_call_output" {
            self.result(msg, "call_id", "output", Some("input_text"));
        } else if msg["role"] == "tool" {
            self.result(msg, "tool_call_id", "content", Some("text"));
        } else if let Some(Value::Array(blocks)) = msg.get_mut("content") {
            for block in blocks {
                if block["type"] == "tool_result" {
                    self.result(block, "tool_use_id", "content", Some("text"));
                }
            }
        }
    }

    fn kiro(&self, msg: &mut Value) {
        if failed(msg) {
            return;
        }
        if let Some(Value::Array(results)) =
            msg.pointer_mut("/userInputMessage/userInputMessageContext/toolResults")
        {
            for result in results {
                self.result(result, "toolUseId", "content", None);
            }
        }
    }
}

// A completed pass counts even when no text became shorter.
pub fn compress_messages(body: &mut Value, enabled: bool) -> bool {
    if !enabled || failed(body) {
        return false;
    }
    let key = if body["conversationState"].is_object() {
        "conversationState"
    } else if body["messages"].is_array() {
        "messages"
    } else if body["input"].is_array() {
        "input"
    } else {
        return false;
    };
    // Commit only after the entire pass succeeds, including all filter calls.
    let original = &body[key];
    let updated = std::panic::catch_unwind(|| {
        let mut data = original.clone();
        let mut calls = Calls::default();
        if let Value::Array(items) = &mut data {
            for msg in items.iter() {
                calls.collect(msg);
            }
            for msg in items {
                calls.message(msg);
            }
        } else {
            for msg in data["history"].as_array().into_iter().flatten() {
                calls.collect(msg);
            }
            calls.collect(&data["currentMessage"]);
            if let Some(Value::Array(history)) = data.get_mut("history") {
                for msg in history {
                    calls.kiro(msg);
                }
            }
            if let Some(msg) = data.get_mut("currentMessage") {
                calls.kiro(msg);
            }
        }
        data
    });
    if let Ok(data) = updated {
        body[key] = data;
        true
    } else {
        false
    }
}

fn normalize(input: &str) -> Option<String> {
    let stripped;
    let input = if input.contains('\x1b') {
        stripped = strip_ansi(input)?;
        stripped.as_str()
    } else {
        input
    };
    let mut out = String::with_capacity(input.len());
    for (i, line) in input.split('\n').enumerate() {
        if i != 0 {
            out.push('\n');
        }
        let line = line.strip_suffix('\r').unwrap_or(line);
        out.push_str(
            line.rsplit_once('\r')
                .map_or(line, |(_, last)| last)
                .trim_end_matches(js_space),
        );
    }
    Some(out)
}

fn dedup(input: &str) -> String {
    let mut out = String::new();
    let mut prev = None;
    let mut duplicates = 0;
    let mut blank = false;
    for line in input.split('\n') {
        if prev == Some(line) {
            duplicates += 1;
            continue;
        }
        let empty = line.trim().is_empty();
        if empty && !blank {
            out.push_str(line);
            out.push('\n');
        }
        if duplicates > 0 {
            out.push_str(&format!("  ... ({duplicates} duplicate lines)\n"));
            duplicates = 0;
        }
        if !empty {
            out.push_str(line);
            out.push('\n');
        }
        prev = (!empty).then_some(line);
        blank = empty;
    }
    if duplicates > 0 {
        out.push_str(&format!("  ... ({duplicates} duplicate lines)\n"));
    }
    out.pop();
    out
}

fn paths(input: &str, search: bool) -> Option<String> {
    const DIRS: usize = 20;
    const FILES: usize = 10;
    let mut groups = std::collections::HashMap::new();
    let mut count = 0;
    let mut lines = input.split('\n');
    let mut out = String::new();
    if search {
        out.push_str(lines.next()?);
        out.push('\n');
    }
    for line in lines.filter(|l| !l.trim().is_empty()) {
        let path = if search {
            let Some(path) = line.trim().strip_prefix("- ") else {
                continue;
            };
            path
        } else {
            line
        };
        let (dir, file) = path
            .rsplit_once(|c| c == '/' || (!search && c == '\\'))
            .unwrap_or((".", path));
        let (total, names) = groups
            .entry(if dir.is_empty() { "/" } else { dir })
            .or_insert((0usize, Vec::new()));
        *total += 1;
        if names.len() < FILES {
            names.push(file);
        }
        count += 1;
    }
    if count == 0 {
        return None;
    }
    out.push_str(&format!("{count} files in {} dirs:\n\n", groups.len()));
    let mut groups: Vec<_> = groups.into_iter().collect();
    groups.sort_unstable_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
    for (dir, (total, names)) in groups.iter().take(DIRS) {
        if search {
            out.push_str(&format!("{dir}/ ({total}):\n"));
        } else {
            out.push_str(&format!("{}/  ({total})\n", dir.replace('\\', "/")));
        }
        for name in names {
            out.push_str(&format!("  {name}\n"));
        }
        if *total > FILES {
            out.push_str(&format!("  +{}\n", *total - FILES));
        }
        if search {
            out.push('\n');
        }
    }
    if groups.len() > DIRS {
        if !search {
            out.push('\n');
        }
        out.push_str(&format!("+{} more dirs\n", groups.len() - DIRS));
    }
    if search {
        out.truncate(out.trim_end_matches('\n').len());
    }
    Some(out)
}

fn js_space(c: char) -> bool {
    c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace())
}

fn build(input: &str) -> String {
    const LIMITS: [usize; 2] = [3, 5];
    let mut warnings = [0usize; 2];
    let mut slots = Vec::with_capacity(LIMITS.len());
    let mut out = String::new();
    let mut lines = input.split('\n').peekable();
    let mut blank = false;
    let kind = |s: &str| {
        let s = s.trim_matches(js_space).to_ascii_lowercase();
        match s.split_once(js_space)?.0 {
            "compiling" => Some(("Compiled", "packages")),
            "downloading" | "downloaded" | "fetching" => Some(("Downloaded", "packages")),
            "collecting" => Some(("Resolved", "pip requirement lines")),
            _ if s.starts_with("requirement already satisfied:")
                || s.strip_prefix("using cached").is_some_and(|rest| rest.starts_with(js_space)) =>
            {
                Some(("Resolved", "pip requirement lines"))
            }
            _ => None,
        }
    };
    while let Some(line) = lines.next() {
        let trimmed = line.trim_matches(js_space).to_ascii_lowercase();
        if blank && trimmed.is_empty() {
            continue;
        }
        blank = trimmed.is_empty();
        if let Some(group) = kind(line) {
            let mut n = 1;
            while lines.next_if(|l| kind(l) == Some(group)).is_some() {
                n += 1;
            }
            if n > 1 {
                out.push_str(&format!("{} {n} {}\n", group.0, group.1));
                continue;
            }
        } else if trimmed.starts_with("npm warn") || trimmed.starts_with("yarn warn") {
            let i = usize::from(!trimmed.starts_with("npm warn deprecated"));
            warnings[i] += 1;
            if warnings[i] > LIMITS[i] {
                if warnings[i] == LIMITS[i] + 1 {
                    slots.push((out.len(), i));
                }
                continue;
            }
        }
        out.push_str(line);
        out.push('\n');
    }
    // Insert backwards to preserve encounter order even at identical offsets.
    for (pos, i) in slots.into_iter().rev() {
        let label = ["deprecated packages", "warnings"][i];
        out.insert_str(
            pos,
            &format!("... +{} more {label}\n", warnings[i] - LIMITS[i]),
        );
    }
    out.truncate(out.trim_end_matches('\n').len());
    out
}

fn porcelain(line: &str) -> Option<(u8, u8, &str)> {
    let [x, y, b' ', ..] = line.as_bytes() else {
        return None;
    };
    let valid = b" MADRCU?!";
    (valid.contains(x) && valid.contains(y)).then(|| (*x, *y, &line[3..]))
}

fn status(input: &str, preserve_original: &mut bool) -> Option<String> {
    let mut branch = "";
    let mut untracked = false;
    let mut expects_untracked = false;
    let mut files: [Vec<&str>; 4] = Default::default();
    for line in input.split('\n') {
        let path = line.trim_matches(js_space);
        if line.starts_with("??") && path == "??" {
            *preserve_original = true;
            return None;
        }
        if path.is_empty() {
            untracked = false;
        } else if let Some(name) = line.strip_prefix("On branch ") {
            branch = name.split(js_space).next().filter(|s| !s.is_empty())?;
        } else if let Some(name) = line.strip_prefix("##") {
            branch = name.trim_start_matches(js_space);
        } else if line.starts_with("Untracked files:") {
            expects_untracked = true;
            untracked = true;
        } else if line.starts_with("nothing to commit, but untracked files present") {
            expects_untracked = true;
            untracked = false;
        } else if untracked {
            if !path.starts_with('(') {
                files[2].push(path);
            }
        } else if let Some((x, y, name)) = porcelain(line) {
            if (x, y) == (b'?', b'?') {
                files[2].push(name);
                continue;
            }
            if b"MADRC".contains(&x) {
                files[0].push(name);
            } else if x == b'U' {
                files[3].push(name);
            }
            if matches!(y, b'M' | b'D') {
                files[1].push(name);
            }
        } else if let Some((kind, name)) = line.trim_start_matches(js_space).split_once(':') {
            let group = match kind {
                "new file" | "renamed" => 0,
                "modified" | "deleted" => 1,
                "both modified" => 3,
                _ => continue,
            };
            let file = name.trim_start_matches(js_space);
            // Preserve the original output if the JS long-form capture cannot safely match.
            if !name.starts_with(js_space) || file.is_empty() || file.contains(['\r', '\u{2028}', '\u{2029}']) {
                return None;
            }
            files[group].push(file.trim_end_matches(js_space));
        }
    }
    if expects_untracked && files[2].is_empty() {
        return None;
    }
    let mut out = String::new();
    if !branch.is_empty() {
        out.push_str(&format!("* {branch}\n"));
    }
    if files.iter().all(Vec::is_empty) {
        if !input.lines().any(|line| {
            line.eq_ignore_ascii_case("nothing to commit, working tree clean")
                || line.eq_ignore_ascii_case("nothing to commit, working directory clean")
        }) {
            return None;
        }
        out.push_str("clean — nothing to commit\n");
    }
    for (label, group) in ["+ Staged", "~ Modified", "? Untracked", "conflicts"]
        .into_iter()
        .zip(files)
    {
        if group.is_empty() {
            continue;
        }
        out.push_str(&format!("{label}: {} files\n", group.len()));
        for name in group {
            out.push_str(&format!("   {name}\n"));
        }
    }
    out.pop();
    Some(out)
}

fn ls(input: &str) -> Option<String> {
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    const NOISE: [&str; 25] = [
        "node_modules",
        ".git",
        "target",
        "__pycache__",
        ".next",
        "dist",
        "build",
        ".cache",
        ".turbo",
        ".vercel",
        ".pytest_cache",
        ".mypy_cache",
        ".tox",
        ".venv",
        "venv",
        "env",
        "coverage",
        ".nyc_output",
        ".DS_Store",
        "Thumbs.db",
        ".idea",
        ".vscode",
        ".vs",
        "*.egg-info",
        ".eggs",
    ];
    let mut dirs = String::new();
    let mut files = String::new();
    let mut extensions = std::collections::HashMap::new();
    let (mut dir_count, mut file_count) = (0, 0);
    for line in input
        .split('\n')
        .filter(|s| !s.is_empty() && !s.starts_with("total "))
    {
        let mut rest = line.trim_start();
        let mut size = 0u64;
        let mut fields = 0;
        while let Some((part, after)) = rest.split_once(char::is_whitespace) {
            rest = after.trim_start();
            if fields >= 4 && MONTHS.contains(&part) {
                let Some((day, after)) = rest.split_once(char::is_whitespace) else {
                    break;
                };
                let Some((time, after)) = after.trim_start().split_once(char::is_whitespace) else {
                    break;
                };
                let decimal = |s: &str| s.bytes().all(|b| b.is_ascii_digit());
                if day.len() > 2
                    || !decimal(day)
                    || !(time.len() == 4 && decimal(time)
                        || time.split_once(':').is_some_and(|(h, m)| {
                            h.len() == 2 && m.len() == 2 && decimal(h) && decimal(m)
                        }))
                {
                    continue;
                }
                let name = after.trim_start();
                if matches!(name, "." | "..") {
                    break;
                }
                if line.trim_start().starts_with('d') || NOISE.contains(&name) {
                    dirs.push_str(&format!("{name}/\n"));
                    dir_count += 1;
                } else if line.trim_start().starts_with(['-', 'l']) {
                    let ext = name
                        .rfind('.')
                        .filter(|i| *i > 0)
                        .map_or("no ext", |i| &name[i..]);
                    extensions.entry(ext).or_insert((0usize, file_count)).0 += 1;
                    file_count += 1;
                    let human = if size >= 1_048_576 {
                        format!("{:.1}M", size as f64 / 1_048_576.0)
                    } else if size >= 1024 {
                        format!("{:.1}K", size as f64 / 1024.0)
                    } else {
                        format!("{size}B")
                    };
                    files.push_str(&format!("{name}  {human}\n"));
                }
                break;
            }
            if let Ok(n) = part.parse::<u64>()
                && n.to_string() == part
            {
                size = n;
            }
            fields += 1;
        }
    }
    if dir_count + file_count == 0 {
        return None;
    }
    let mut out = format!("{dirs}{files}\nSummary: {file_count} files, {dir_count} dirs");
    if !extensions.is_empty() {
        let mut sorted: Vec<_> = extensions.into_iter().collect();
        sorted.sort_unstable_by_key(|(_, (n, first))| (std::cmp::Reverse(*n), *first));
        let mut parts: Vec<_> = sorted
            .iter()
            .take(5)
            .map(|(e, (n, _))| format!("{n} {e}"))
            .collect();
        if sorted.len() > 5 {
            parts.push(format!("+{} more", sorted.len() - 5));
        }
        out.push_str(&format!(" ({})", parts.join(", ")));
    }
    Some(out)
}

fn go_event(line: &str) -> Option<Value> {
    let event: Value = serde_json::from_str(line.trim().trim_start_matches('\u{feff}')).ok()?;
    matches!(
        event["Action"].as_str()?,
        "run"
            | "pause"
            | "cont"
            | "pass"
            | "bench"
            | "fail"
            | "output"
            | "skip"
            | "start"
            | "build-output"
            | "build-fail"
    )
    .then_some(event)
}

fn go(input: &str) -> Option<String> {
    #[derive(Default)]
    struct Package {
        passed: usize,
        failed: bool,
        build: Option<String>,
        tests: Vec<String>,
        output: std::collections::HashMap<String, String>,
    }
    let mut packages = std::collections::HashMap::new();
    let mut order = Vec::new();
    let mut builds = std::collections::HashMap::new();
    let mut residual = String::new();
    let (mut passed, mut skipped) = (0, 0);
    for raw in input.split('\n').filter(|s| !s.trim().is_empty()) {
        let Some(event) = go_event(raw) else {
            residual.push_str(raw);
            residual.push('\n');
            continue;
        };
        let action = event["Action"].as_str()?;
        if action == "build-fail" {
            continue;
        }
        if action == "build-output" {
            let line = event["Output"].as_str()?.trim();
            if !line.is_empty() && !line.starts_with('#') {
                builds
                    .entry(event["ImportPath"].as_str()?.to_owned())
                    .or_insert_with(String::new)
                    .push_str(&format!("  {line}\n"));
            }
            continue;
        }
        let name = nonempty(&event["Package"]).unwrap_or("unknown");
        let pkg = packages.entry(name.to_owned()).or_insert_with(|| {
            order.push(name.to_owned());
            Package::default()
        });
        let test = nonempty(&event["Test"]).unwrap_or("");
        match action {
            "output" => {
                let line = event["Output"].as_str()?.trim();
                if !test.is_empty() || !line.is_empty() {
                    let pad = if test.is_empty() { "  " } else { "     " };
                    pkg.output
                        .entry(test.to_owned())
                        .or_default()
                        .push_str(&format!("{pad}{line}\n"));
                }
            }
            "pass" if !test.is_empty() => {
                passed += 1;
                pkg.passed += 1;
            }
            "skip" if !test.is_empty() => skipped += 1,
            "fail" if !test.is_empty() => pkg.tests.push(test.to_owned()),
            "fail" => {
                if let Some(path) = nonempty(&event["FailedBuild"]) {
                    pkg.build = Some(path.to_owned());
                } else {
                    pkg.failed = true;
                }
            }
            _ => (),
        }
    }
    let mut failures = 0;
    let mut details: [String; 3] = Default::default();
    let mut remaining = input.len();
    for name in &order {
        let pkg = packages.get(name)?;
        let short = name.rsplit('/').next()?;
        if pkg.failed && pkg.tests.is_empty() && pkg.build.is_none() {
            failures += 1;
            details[0].push_str(&format!("\n{short} [FAIL]\n"));
            if let Some(lines) = pkg.output.get("") {
                details[0].push_str(lines);
            }
        }
        if let Some(path) = &pkg.build {
            failures += 1;
            details[1].push_str(&format!("\n{short} [build failed]\n"));
            if let Some(lines) = builds.get(path) {
                remaining = remaining.checked_sub(lines.len())?;
                details[1].push_str(lines);
            }
        }
        if !pkg.tests.is_empty() {
            failures += pkg.tests.len();
            details[2].push_str(&format!(
                "\n{short} ({} passed, {} failed)\n",
                pkg.passed,
                pkg.tests.len()
            ));
            for test in &pkg.tests {
                details[2].push_str(&format!("  [FAIL] {test}\n"));
                if let Some(lines) = pkg.output.get(test) {
                    remaining = remaining.checked_sub(lines.len())?;
                    details[2].push_str(lines);
                }
            }
        }
    }
    if failures == 0 && passed == 0 {
        return None;
    }
    let mut out = format!("Go test: {passed} passed, {failures} failed");
    if skipped > 0 {
        out.push_str(&format!(", {skipped} skipped"));
    }
    out.push_str(&format!(" in {} packages\n", packages.len()));
    for section in details {
        out.push_str(&section);
    }
    if !residual.is_empty() {
        out.push('\n');
        out.push_str(&residual);
    }
    out.truncate(out.trim_end_matches('\n').len());
    Some(out)
}

const GIT_LOG_MAX_LINES: usize = 200;
const GIT_DIFF_MAX_LINES: usize = 500;
const GIT_DIFF_HUNK_MAX_LINES: usize = 100;
const GREP_PER_FILE_MAX: usize = 10;
const GRAPH: [char; 5] = ['*', '|', '/', '\\', ' '];
const SHA_LENGTH: std::ops::RangeInclusive<usize> = 7..=40;

#[derive(PartialEq)]
enum LossyFilter {
    GitLog,
    GitDiff,
    Grep,
    ReadNumbered,
    SmartTruncate,
}

// Recognize disabled shapes without falling through to a lower-priority filter.
const DISABLED_FILTERS: &[LossyFilter] = &[
    LossyFilter::GitLog,
    LossyFilter::GitDiff,
    LossyFilter::Grep,
    LossyFilter::ReadNumbered,
    LossyFilter::SmartTruncate,
];

impl LossyFilter {
    fn auto_apply(self, input: &str) -> Option<String> {
        if DISABLED_FILTERS.contains(&self) {
            return None;
        }
        let out = match self {
            Self::GitLog => git_log(input),
            Self::GitDiff => git_diff(input),
            Self::Grep => grep(input)?,
            Self::ReadNumbered => truncate_lines(input, " (file continues)")?,
            Self::SmartTruncate => truncate_lines(input, "")?,
        };
        (!out.is_empty() && out.encode_utf16().count() < input.encode_utf16().count()).then_some(out)
    }
}

const SMART_TRUNCATE_MIN_LINES: usize = 250;
const SMART_TRUNCATE_HEAD: usize = 120;
const SMART_TRUNCATE_TAIL: usize = 60;
const NUMBERED_SAMPLE: usize = 100;
const MIN_SAMPLE_LINES: usize = 5;

fn long_output(input: &str) -> bool {
    input.split('\n').nth(SMART_TRUNCATE_MIN_LINES - 1).is_some()
}

fn truncate_lines(input: &str, suffix: &str) -> Option<String> {
    let count = input.split('\n').count();
    if count < SMART_TRUNCATE_MIN_LINES {
        return None;
    }
    // Slice at newline boundaries without allocating a vector for the entire output.
    let (start, _) = input.match_indices('\n').nth(SMART_TRUNCATE_HEAD - 1)?;
    let (end, _) = input.rmatch_indices('\n').nth(SMART_TRUNCATE_TAIL - 1)?;
    let cut = count - SMART_TRUNCATE_HEAD - SMART_TRUNCATE_TAIL;
    Some(format!("{}\n... +{cut} lines truncated{suffix}{}", &input[..start], &input[end..]))
}

fn git_log(input: &str) -> String {
    let mut out = Vec::new();
    let mut skipped = 0;
    let mut in_commit = false;
    let mut subject_seen = false;
    let hex_len = |s: &str| s.bytes().take_while(u8::is_ascii_hexdigit).count();
    for raw in input.split('\n') {
        let line = raw.trim_end();
        let trimmed = line.trim_start();
        let bare = trimmed.trim_start_matches(GRAPH);
        let graph = bare.len() < trimmed.len();
        let header = bare.get(..7).is_some_and(|p| p.eq_ignore_ascii_case("commit "))
            && {
                let hash = &bare[7..];
                let n = hex_len(hash);
                if graph { n >= *SHA_LENGTH.start() } else { SHA_LENGTH.contains(&n) && n == hash.len() }
            };
        let keep = if header {
            in_commit = true;
            subject_seen = false;
            line.to_owned()
        } else if in_commit {
            if trimmed.is_empty() {
                continue;
            }
            let summary = trimmed.trim_start_matches(|c: char| c.is_ascii_digit());
            if ["Author:", "Date:"].iter().any(|key| {
                bare.get(..key.len()).is_some_and(|p| p.eq_ignore_ascii_case(key))
            }) {
                trimmed.to_owned()
            } else if !subject_seen && line.as_bytes().windows(5)
                .take_while(|w| GRAPH.contains(&char::from(w[0])))
                .enumerate()
                .any(|(i, w)| {
                    w.starts_with(b"    ") && !line[i + 4..].starts_with(char::is_whitespace)
                })
            {
                subject_seen = true;
                format!("  Subject: {trimmed}")
            } else if summary.len() < trimmed.len() && summary.strip_prefix(" file").is_some_and(|s| {
                s.trim_start_matches(|c: char| c.is_ascii_alphanumeric() || c == '_').starts_with(" changed")
            }) {
                format!("  {trimmed}")
            } else if trimmed.starts_with("diff --git ") {
                "  ... diff body omitted".to_owned()
            } else {
                continue;
            }
        } else if graph && bare.is_empty() {
            continue;
        } else if graph && SHA_LENGTH.contains(&hex_len(bare))
            && bare[hex_len(bare)..].starts_with(char::is_whitespace)
        {
            bare.to_owned()
        } else {
            trimmed.to_owned()
        };
        if out.len() < GIT_LOG_MAX_LINES {
            out.push(keep);
        } else {
            skipped += 1;
        }
    }
    if skipped > 0 {
        out.push(format!("... ({skipped} more lines)"));
    }
    out.join("\n")
}

fn git_diff(input: &str) -> String {
    let mut out = Vec::new();
    let mut file = "";
    let (mut added, mut removed) = (0, 0);
    let mut in_hunk = false;
    let (mut shown, mut skipped) = (0, 0);
    let mut truncated = false;
    let mut lines = input.split('\n');
    loop {
        let line = lines.next();
        let new_file = line.is_some_and(|l| l.starts_with("diff --git"));
        let new_hunk = line.is_some_and(|l| l.starts_with("@@"));
        if new_file || new_hunk || line.is_none() {
            if skipped > 0 {
                out.push(format!("  ... ({skipped} lines truncated)"));
                truncated = true;
                skipped = 0;
            }
            shown = 0;
            if !new_hunk && !file.is_empty() && (added > 0 || removed > 0) {
                out.push(format!("  +{added} -{removed}"));
            }
        }
        let Some(line) = line else { break };
        if new_file {
            file = line.split_once(" b/").map_or("unknown", |(_, name)| name);
            out.push(format!("\n{file}"));
            added = 0;
            removed = 0;
            in_hunk = false;
        } else if new_hunk {
            in_hunk = true;
            out.push(format!("  {line}"));
        } else if in_hunk {
            let plus = line.starts_with('+') && !line.starts_with("+++");
            let minus = line.starts_with('-') && !line.starts_with("---");
            added += usize::from(plus);
            removed += usize::from(minus);
            if shown < GIT_DIFF_HUNK_MAX_LINES {
                if plus || minus || (shown > 0 && !line.starts_with('\\')) {
                    out.push(format!("  {line}"));
                    shown += 1;
                }
            } else if plus || minus {
                skipped += 1;
            }
        }
        if out.len() >= GIT_DIFF_MAX_LINES {
            out.push("\n... (more changes truncated)".to_owned());
            truncated = true;
            lines = "".split('\n');
            lines.next();
        }
    }
    if truncated {
        out.push("[full diff: rtk git diff --no-compact]".to_owned());
    }
    out.join("\n")
}

fn grep_parts(line: &str) -> Option<(&str, &str, &str)> {
    let (file, rest) = line.split_once(':')?;
    let (number, content) = rest.split_once(':')?;
    (!number.is_empty() && number.bytes().all(|b| b.is_ascii_digit())).then_some((file, number, content))
}

fn grep(input: &str) -> Option<String> {
    use std::fmt::Write;
    let mut files = HashMap::new();
    let mut total = 0;
    for (file, number, content) in input.split('\n').filter_map(grep_parts) {
        let (count, rows) = files.entry(file).or_insert_with(|| (0usize, Vec::new()));
        total += 1;
        *count += 1;
        if *count <= GREP_PER_FILE_MAX {
            rows.push((number, content.trim()));
        }
    }
    if total == 0 {
        return None;
    }
    let mut files: Vec<_> = files.into_iter().collect();
    files.sort_unstable_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
    let mut out = format!("{total} matches in {}F:\n\n", files.len());
    for (file, (count, rows)) in files {
        writeln!(out, "[file] {file} ({count}):").ok()?;
        for (number, content) in rows {
            writeln!(out, "  {number:>4}: {content}").ok()?;
        }
        if count > GREP_PER_FILE_MAX {
            writeln!(out, "  +{}", count - GREP_PER_FILE_MAX).ok()?;
        }
        out.push('\n');
    }
    Some(out)
}

fn filter(input: &str, preserve_original: &mut bool) -> Option<String> {
    let head =
        String::from_utf16_lossy(&input.encode_utf16().take(DETECT_WINDOW).collect::<Vec<_>>());
    const JS_BREAKS: [char; 4] = ['\n', '\r', '\u{2028}', '\u{2029}'];
    let lines: Vec<_> = head.split('\n').filter(|l| !l.trim_matches(js_space).is_empty()).collect();
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    let git_lines = head.split(JS_BREAKS);
    if git_lines.clone().any(|line| {
        line.trim_start_matches(GRAPH).strip_prefix("commit ").is_some_and(|h| {
            SHA_LENGTH.contains(&h.len()) && h.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        })
    }) {
        return LossyFilter::GitLog.auto_apply(input);
    }
    if git_lines.clone().any(|l| l.starts_with("diff --git ") || l.starts_with("@@ ")) {
        return LossyFilter::GitDiff.auto_apply(input);
    }
    if git_lines.into_iter().any(|l| {
        [
            "On branch ",
            "nothing to commit",
            "Changes not ",
            "Changes to be ",
            "Untracked files:",
        ]
        .iter()
        .any(|prefix| l.starts_with(*prefix))
    }) {
        return status(input, preserve_original);
    }
    if head.contains("=== test session starts") {
        let text = strip_ansi(input)?;
        for (i, line) in text.split_inclusive('\n').scan(0, |pos, l| {
            let i = *pos;
            *pos += l.len();
            Some((i, l))
        }) {
            let t = line.trim();
            if t.starts_with('=')
                && t.ends_with('=')
                && matches!(t.trim_matches('='), " FAILURES " | " ERRORS ")
            {
                return Some(text[i..].trim_end_matches('\n').to_owned());
            }
        }
        return Some(text);
    }
    for line in &lines {
        if line.trim().starts_with("go: downloading ") {
            continue;
        }
        let Some(event) = go_event(line) else { break };
        if nonempty(&event["Package"]).is_some()
            || nonempty(&event["Test"]).is_some()
            || event.get("Output").is_some()
            || event.get("Elapsed").is_some()
        {
            return go(input);
        }
    }
    let lower = head.to_ascii_lowercase();
    // JS multiline anchors start a match, but whitespace can span line breaks.
    let starts = std::iter::once(0).chain(
        lower.match_indices(['\n', '\r', '\u{2028}', '\u{2029}']).map(|(i, sep)| i + sep.len()),
    );
    if starts.into_iter().any(|start| {
        let l = &lower[start..];
        let progress = l.trim_start_matches(js_space);
        [
            "npm warn",
            "npm error",
            "npm err!",
            "yarn warn",
            "yarn error",
            "[error]",
            "build success",
            "build failed",
            "successfully installed",
            "successfully built",
            "error:",
        ]
        .iter()
        .any(|prefix| l.starts_with(*prefix))
            || progress.strip_prefix("finished").is_some_and(|rest| rest.starts_with(js_space))
            || progress.split_once(js_space).is_some_and(|(word, rest)| {
                matches!(word, "compiling" | "downloading") && !rest.trim_start_matches(js_space).is_empty()
            })
            || l.strip_prefix("added ")
                .and_then(|s| s.split_once(" package"))
                .is_some_and(|(n, _)| digits(n))
    }) {
        return Some(build(input));
    }
    let numbered = |l: &&&str| {
        l.trim_start_matches(js_space)
            .split_once('|')
            .is_some_and(|(n, _)| digits(n))
    };
    if lines.len() >= 3
        && lines.iter().filter(numbered).count() * 5 < lines.len() * 3
        && lines
            .iter()
            .filter(|l| {
                l.split(JS_BREAKS).any(|part| {
                    porcelain(part).is_some_and(|(_, _, path)| {
                        !path.is_empty() && !path.starts_with(js_space)
                    })
                })
            })
            .count()
            * 5
            >= lines.len() * 3
    {
        return status(input, preserve_original);
    }
    if lines.iter().take(5).any(|l| grep_parts(l).is_some()) {
        return LossyFilter::Grep.auto_apply(input);
    }
    if lines.len() >= 3
        && lines.iter().all(|l| {
            let s = l.trim();
            matches!(
                s.as_bytes(),
                [b'a'..=b'z' | b'A'..=b'Z', b':', b'/' | b'\\', ..]
            ) || !s.contains(':') && (s.starts_with('.') || s.contains('/'))
        })
    {
        return paths(input, false);
    }
    if ["├──", "└──", "│  "].iter().any(|g| head.contains(*g)) {
        let mut out = String::new();
        let mut end = 0;
        for line in input.split('\n') {
            if line.contains("director") && line.contains("file")
                || out.is_empty() && line.trim().is_empty()
            {
                continue;
            }
            out.push_str(line);
            if !line.trim().is_empty() {
                end = out.len();
            }
            out.push('\n');
        }
        out.truncate(end);
        return Some(out);
    }
    if head
        .split(JS_BREAKS)
        .any(|l| l.strip_prefix("total ").is_some_and(digits))
        || lines
            .iter()
            .filter(|l| {
                let bytes = l.as_bytes();
                bytes.len() >= 10
                    && b"-dlbcps".contains(&bytes[0])
                    && bytes[1..10].iter().all(|b| b"rwx-".contains(b))
            })
            .count()
            >= 3
    {
        return ls(input);
    }
    if head
        .strip_prefix("Result of search in '")
        .and_then(|s| s.split_once('\''))
        .and_then(|(_, suffix)| suffix.strip_prefix(" (total "))
        .and_then(|s| s.split_once(" file"))
        .is_some_and(|(n, end)| digits(n) && (end.starts_with("):") || end.starts_with("s):")))
    {
        return paths(input, true);
    }
    if long_output(&head) {
        let sample: Vec<_> = head
            .split('\n')
            .take(NUMBERED_SAMPLE)
            .filter(|l| !l.is_empty())
            .collect();
        if sample.len() >= MIN_SAMPLE_LINES
            && sample.iter().filter(numbered).count() * 10 >= sample.len() * 7
        {
            return LossyFilter::ReadNumbered.auto_apply(input);
        }
    }
    if lines.len() >= MIN_SAMPLE_LINES {
        return Some(dedup(input));
    }
    if long_output(input) {
        return LossyFilter::SmartTruncate.auto_apply(input);
    }
    None
}

fn compress_text(text: &str, known: bool) -> Option<String> {
    let size = text.encode_utf16().take(RAW_CAP + 1).count();
    if !(MIN_COMPRESS_SIZE..=RAW_CAP).contains(&size) {
        return None;
    }
    let normalized = if known { Some(normalize(text)?) } else { None };
    let base = normalized.as_deref().unwrap_or(text);
    let shorter = |s: &String| !s.is_empty() && s.encode_utf16().count() < size;
    let mut preserve_original = false;
    let filtered = filter(base, &mut preserve_original);
    if preserve_original {
        return None;
    }
    filtered.filter(shorter).or_else(|| normalized.filter(shorter))
}
