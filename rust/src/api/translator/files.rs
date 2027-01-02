use super::*;
use axum::extract::Query;
use serde::Deserialize;

#[derive(Deserialize)]
pub(super) struct Params {
    file: Option<String>,
}

fn allowed(name: &str) -> Result<&str> {
    match name {
        "1_req_client.json" | "2_req_source.json" | "3_req_openai.json" | "4_req_target.json"
        | "5_res_provider.txt" | "6_res_openai.txt" | "7_res_client.txt" | "7_res_client.json" => {
            Ok(name)
        }
        _ => Err(bad("Invalid file name")),
    }
}

// Keep the eight editor slots in the instance store, never in a client-selected path.
pub(super) async fn load(
    State(pool): State<SqlitePool>,
    params: std::result::Result<Query<Params>, axum::extract::rejection::QueryRejection>,
) -> Result<Response> {
    let Query(params) = params.map_err(|_| bad("Invalid file name"))?;
    let file = params.file.as_deref().filter(|f| !f.is_empty());
    let file = allowed(file.ok_or_else(|| bad("File parameter required"))?)?;
    let raw: Option<String> = sqlx::query_scalar("SELECT value FROM kv WHERE scope='translator' AND key=?")
        .bind(file)
        .fetch_optional(&pool)
        .await?;
    let content: String = match raw {
        Some(value) => serde_json::from_str(&value)?,
        None => legacy_draft(file).await?.ok_or_else(|| Failure(404, "File not found".into()))?,
    };
    Ok(response(
        StatusCode::OK,
        json!({"success":true,"content":sanitize(&content)}),
    ))
}

// Only consult the administrator-selected legacy instance, never an HTTP-supplied directory.
async fn legacy_draft(file: &str) -> Result<Option<String>> {
    use std::{io::Read, path::PathBuf};
    const MAX_DRAFT: u64 = 2 * 1024 * 1024;
    let Some(root) = std::env::var_os("TRANSLATOR_LEGACY_ROOT").map(PathBuf::from) else {
        return Ok(None);
    };
    let path = root.join("logs").join("translator").join(allowed(file)?);
    let failed = || Failure(500, "Cannot read legacy translator draft".into());
    tokio::task::spawn_blocking(move || {
        if !root.is_absolute() { return Err(failed()); }
        let mut dirs = path.ancestors().skip(1).collect::<Vec<_>>();
        dirs.reverse();
        for dir in dirs {
            let meta = match dir.symlink_metadata() {
                Ok(meta) => meta,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                Err(_) => return Err(failed()),
            };
            if !meta.is_dir() || !safe_entry(&meta) { return Err(failed()); }
        }
        let meta = match path.symlink_metadata() {
            Ok(meta) => meta,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err(failed()),
        };
        if !meta.is_file() || !safe_entry(&meta) || meta.len() > MAX_DRAFT { return Err(failed()); }
        let opened = std::fs::File::open(&path).map_err(|_| failed())?;
        let current = opened.metadata().map_err(|_| failed())?;
        if !current.is_file() || !safe_entry(&current) { return Err(failed()); }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if current.ino() != meta.ino() || current.dev() != meta.dev() || current.nlink() != 1 {
                return Err(failed());
            }
        }
        let mut draft = String::new();
        opened.take(MAX_DRAFT + 1).read_to_string(&mut draft).map_err(|_| failed())?;
        if draft.len() as u64 > MAX_DRAFT { return Err(failed()); }
        Ok(Some(draft))
    }).await.map_err(|_| failed())?
}

fn safe_entry(meta: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const REPARSE_POINT: u32 = 0x400;
        if meta.file_attributes() & REPARSE_POINT != 0 { return false; }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.mode() & 0o022 != 0 { return false; }
    }
    !meta.is_symlink()
}

fn sensitive(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    let name = lower.replace(['-', '_', '.', ' ', '\t'], "");
    lower.rsplit(['-', '_', '.']).next() == Some("auth")
        || matches!(name.as_str(), "key" | "sig" | "sessionid" | "credentials" | "x9rrealip")
        || ["authorization", "apikey", "accesskey", "subscriptionkey", "token", "secret", "password", "privatekey", "cookie", "bearer", "signature", "credential"]
            .iter().any(|suffix| name.ends_with(suffix))
}

fn redact_text(text: &str) -> String {
    use std::sync::LazyLock;
    static SECRET: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(
        r#"(?i)\bbearer[ \t]+[^\s,;"']+|https?://[^/?#\s]*@"#
    ).expect("credential text"));
    static PARAM: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(
        r"([?&#])([^?&#=\s]+)=[^&#\s]*"
    ).expect("URL parameter"));
    static FIELD: LazyLock<regex::Regex> = LazyLock::new(|| regex::Regex::new(
        r#"(?m)^[ \t]*["']?([\w.%-]+)["']?[ \t]*[:=][^\r\n]*"#
    ).expect("debug field"));
    let masked = SECRET.replace_all(text, "[REDACTED]");
    let masked = PARAM.replace_all(&masked, |caps:&regex::Captures<'_>| {
        let decoded = url::form_urlencoded::parse(caps[2].as_bytes()).next().map(|(k,_)|k).unwrap_or_default();
        if !sensitive(&decoded) && !decoded.eq_ignore_ascii_case("code") { return caps[0].to_owned(); }
        format!("{}{}=[REDACTED]", &caps[1], &caps[2])
    });
    FIELD.replace_all(&masked, |caps:&regex::Captures<'_>| {
        if sensitive(&caps[1]) { format!("{}: [REDACTED]", &caps[1]) } else { caps[0].to_owned() }
    }).into_owned()
}

fn sanitize(content: &str) -> String {
    if let Ok(mut value) = serde_json::from_str::<Value>(content) {
        return if redact(&mut value) { value.to_string() } else { content.to_owned() };
    }
    let mut output = String::with_capacity(content.len());
    for line in content.split_inclusive('\n') {
        let raw = line.trim_end_matches(['\r','\n']);
        let payload = raw.trim_start().strip_prefix("data:").unwrap_or(raw).trim_start();
        let prefix = &raw[..raw.len()-payload.len()];
        if let Ok(mut value) = serde_json::from_str::<Value>(payload) {
            output.push_str(prefix);
            if redact(&mut value) { output.push_str(&value.to_string()); } else { output.push_str(payload); }
        } else if payload.starts_with(['{','[']) && payload.trim() != "[DONE]" {
            output.push_str(prefix);
            output.push_str("[REDACTED]");
        } else {
            output.push_str(prefix);
            output.push_str(&redact_text(payload));
        }
        output.push_str(&line[raw.len()..]);
    }
    output
}

pub(super) fn redact(value: &mut Value) -> bool { visit(value, false) }

fn visit(value: &mut Value, schema: bool) -> bool {
    let mut changed = false;
    match value {
        Value::Object(map) => {
            let logprob = map.get("logprob").is_some_and(Value::is_number);
            for (key, child) in map.iter_mut() {
                let name = key.to_ascii_lowercase().replace(['-', '_', '.', ' '], "");
                let definition = schema && (child.get("type").is_some() || child.get("$ref").is_some());
                let counter = name == "token" && (child.is_number() || logprob);
                if !definition && !counter && (name.ends_with("headers") || name == "providerspecificdata" || sensitive(key)) {
                    *child = if name.ends_with("headers") { json!({}) } else { Value::Null };
                    changed = true;
                } else { changed |= visit(child, name == "properties"); }
            }
        }
        Value::Array(items) => { for item in items { changed |= visit(item, schema); } }
        Value::String(text) => {
            if let Ok(mut url) = url::Url::parse(text)
                && matches!(url.scheme(), "http" | "https")
                && (url.query().is_some() || url.fragment().is_some() || !url.username().is_empty() || url.password().is_some())
            {
                url.set_query(None);
                url.set_fragment(None);
                *text = format!("{}{}", url.origin().ascii_serialization(), url.path());
                changed = true;
            }
            let safe = redact_text(text);
            if safe != *text { *text = safe; changed = true; }
        }
        _ => {}
    }
    changed
}

pub(super) fn collect(value:&Value, secrets:&mut Vec<String>) {
    match value {
        Value::Object(fields) => for (key, v) in fields {
            if let Some(raw) = v.as_str().filter(|s| !s.is_empty() && sensitive(key)) {
                secrets.push(raw.to_owned());
                let encoded: String = url::form_urlencoded::byte_serialize(raw.as_bytes()).collect();
                secrets.push(encoded.replace('+', "%20"));
                secrets.push(encoded);
                let quoted = v.to_string();
                secrets.push(quoted[1..quoted.len()-1].to_owned());
            } else { collect(v,secrets); }
        },
        Value::Array(items) => for v in items { collect(v,secrets); },
        _ => {}
    }
}

pub(super) fn masked_stream(upstream:reqwest::Response, mut secrets:Vec<String>)->Body {
    use futures_util::StreamExt;
    secrets.sort_unstable_by(|a,b| b.len().cmp(&a.len()).then_with(||a.cmp(b)));
    secrets.dedup();
    let keep=secrets.first().map_or(0, |s|s.len().saturating_sub(1));
    let multiline=secrets.iter().any(|s|s.contains('\n'));
    let mut stream=upstream.bytes_stream();
    Body::from_stream(async_stream::stream! {
        let mut pending=Vec::new();
        loop {
            let last = match stream.next().await {
                Some(Ok(bytes)) => { pending.extend_from_slice(&bytes); false }
                Some(Err(_)) => { yield Err(std::io::Error::other("Provider stream interrupted")); return; }
                None => true,
            };
            let mut end = if last { pending.len() } else { pending.len().saturating_sub(keep) };
            if !multiline && let Some(pos)=pending.iter().rposition(|&b|b==b'\n') { end=end.max(pos+1); }
            let mut out=Vec::with_capacity(end);
            let mut pos=0;
            while pos<end {
                if let Some(secret)=secrets.iter().find(|s|pending[pos..].starts_with(s.as_bytes())) {
                    out.extend_from_slice(b"[REDACTED]");pos+=secret.len();
                } else {out.push(pending[pos]);pos+=1;}
            }
            pending.drain(..pos);
            if !out.is_empty() { yield Ok(bytes::Bytes::from(out)); }
            if last { break; }
        }
    })
}

pub(super) async fn save(State(pool): State<SqlitePool>, input: Input) -> Result<Response> {
    let request = parse(input)?;
    let invalid = || bad("File and content required");
    let file = allowed(field(&request, "file").ok_or_else(invalid)?)?;
    let content = request["content"].as_str().ok_or_else(invalid)?;
    let encoded = serde_json::to_string(&sanitize(content))?;
    let mut tx = pool.begin().await?;
    sqlx::query("DELETE FROM kv WHERE scope='translator' AND key=?")
        .bind(file)
        .execute(&mut *tx)
        .await?;
    sqlx::query("INSERT INTO kv(scope,key,value) VALUES('translator',?,?)")
        .bind(file)
        .bind(encoded)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(response(StatusCode::OK, json!({"success":true})))
}
