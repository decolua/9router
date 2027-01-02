use super::cursor_request::{agent_conversation, is_agent_capable_request};
use serde_json::Value;
use std::io::{self, Write};
use uuid::Uuid;

const MAX_BYTES: usize = 8 * 1024 * 1024;
const MAX_DEPTH: usize = 64;
const HEADER: usize = 5;
const TOO_LARGE: &str = "Cursor request exceeds size limit";
type Result<T = ()> = std::result::Result<T, &'static str>;

#[derive(Default)]
struct Proto(Vec<u8>);

impl Proto {
    fn append(&mut self, bytes: &[u8]) -> Result {
        if bytes.len() > MAX_BYTES - self.0.len() {
            return Err(TOO_LARGE);
        }
        self.0.extend_from_slice(bytes);
        Ok(())
    }

    fn varint(&mut self, mut n: usize) -> Result {
        while n >= 128 {
            self.append(&[(n as u8) | 128])?;
            n >>= 7;
        }
        self.append(&[n as u8])
    }

    fn int(&mut self, field: usize, n: usize) -> Result {
        self.varint(field << 3)?;
        self.varint(n)
    }

    fn bytes(&mut self, field: usize, data: &[u8]) -> Result {
        self.varint((field << 3) | 2)?;
        self.varint(data.len())?;
        self.append(data)
    }

    fn text(&mut self, field: usize, text: &str) -> Result {
        self.bytes(field, text.as_bytes())
    }

    fn message(&mut self, field: usize, build: impl FnOnce(&mut Proto) -> Result) -> Result {
        let mut child = Proto::default();
        build(&mut child)?;
        self.bytes(field, &child.0)
    }

    fn value(&mut self, value: &Value, depth: usize) -> Result {
        if depth > MAX_DEPTH {
            return Err("Cursor tool schema exceeds depth limit");
        }
        match value {
            Value::Null => self.int(1, 0),
            Value::Bool(b) => self.int(4, usize::from(*b)),
            Value::Number(n) => {
                let number = n.as_f64().ok_or("Invalid Cursor schema number")?;
                self.varint((2 << 3) | 1)?;
                self.append(&number.to_le_bytes())
            }
            Value::String(s) => self.text(3, s),
            Value::Array(list) => self.message(6, |items| {
                for item in list {
                    items.message(1, |v| v.value(item, depth + 1))?;
                }
                Ok(())
            }),
            Value::Object(map) => self.message(5, |fields| {
                for (key, item) in map {
                    fields.message(1, |entry| {
                        entry.text(1, key)?;
                        entry.message(2, |v| v.value(item, depth + 1))
                    })?;
                }
                Ok(())
            }),
        }
    }
}

// Bound the input before expanding conversation history or serializing tool schemas.
struct Budget(usize);

impl Write for Budget {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0 = self
            .0
            .checked_sub(buf.len())
            .ok_or_else(|| io::Error::other(TOO_LARGE))?;
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn nonempty(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.is_empty())
}

fn tool(out: &mut Proto, tool: &Value, agent: bool) -> Result {
    let function = &tool["function"];
    let attr = |key: &str| {
        nonempty(&function[key])
            .or_else(|| nonempty(&tool[key]))
            .unwrap_or_default()
    };
    let name = attr("name");
    let description = attr("description");
    if agent || !name.is_empty() {
        out.text(1, name)?;
    }
    if agent || !description.is_empty() {
        out.text(2, description)?;
    }
    let parameters = function.get("parameters").filter(|v| !v.is_null());
    if agent {
        let schema = parameters.or_else(|| {
            ["parameters", "inputSchema", "input_schema"]
                .iter()
                .find_map(|key| tool.get(*key).filter(|v| !v.is_null()))
        });
        out.message(3, |v| match schema {
            Some(schema) => v.value(schema, 0),
            None => v.bytes(5, &[]),
        })?;
        out.text(4, "9router")?;
        return out.text(5, name);
    }
    if let Some(schema) = parameters.or_else(|| tool.get("input_schema"))
        && schema.as_object().is_some_and(|map| !map.is_empty())
    {
        out.text(3, &schema.to_string())?;
    }
    out.text(4, "custom")
}

fn agent_run(
    run: &mut Proto,
    messages: &[Value],
    model: &str,
    tools: &[Value],
    effort: &str,
) -> Result {
    let (prompt, history) = agent_conversation(messages);
    run.bytes(1, &[])?;
    run.message(2, |action| {
        action.message(1, |user| {
            user.message(1, |msg| {
                msg.text(1, &prompt)?;
                msg.text(2, &Uuid::new_v4().to_string())?;
                msg.bytes(3, &[])?;
                msg.int(4, 1)
            })?;
            if !history.is_empty() {
                user.message(7, |past| {
                    for (assistant, text) in history {
                        let role = if assistant { 2 } else { 1 };
                        past.message(1, |entry| {
                            entry.message(role, |turn| {
                                turn.message(1, |part| part.message(1, |body| body.text(1, &text)))
                            })
                        })?;
                    }
                    Ok(())
                })?;
            }
            Ok(())
        })
    })?;
    run.message(3, |details| {
        details.text(1, model)?;
        details.text(3, model)?;
        details.text(4, model)
    })?;
    if !tools.is_empty() {
        run.message(4, |definitions| {
            for item in tools {
                definitions.message(1, |out| tool(out, item, true))?;
            }
            Ok(())
        })?;
    }
    run.message(9, |requested| {
        requested.text(1, model)?;
        requested.int(7, 1)?;
        let lower = effort.to_ascii_lowercase();
        let value = match lower.as_str() {
            "" | "none" => return Ok(()),
            "ultra" => "max",
            "minimal" => "low",
            other => other,
        };
        requested.message(3, |parameter| {
            let key = if model.to_ascii_lowercase().contains("gpt-") {
                "reasoning"
            } else {
                "effort"
            };
            parameter.text(1, key)?;
            parameter.text(2, value)
        })
    })
}

const BAD_IMAGE: &str = "Invalid or unsupported Cursor inline image";
const MAX_IMAGE_BYTES: usize = 4 * 1024 * 1024;
const MAX_IMAGES: usize = 16;
const MESSAGE_IMAGE: usize = 10;

fn decode_image(data: &str) -> Result<Vec<u8>> {
    let digits = data.trim_end_matches('=');
    let padding = data.len() - digits.len();
    if digits.is_empty() || padding > 2 || !data.len().is_multiple_of(4) {
        return Err(BAD_IMAGE);
    }
    let size = data.len() / 4 * 3 - padding;
    if size > MAX_IMAGE_BYTES {
        return Err(TOO_LARGE);
    }
    let mut bytes = Vec::with_capacity(size);
    let mut acc = 0u16;
    let mut bits = 0;
    for ch in digits.bytes() {
        let digit = match ch {
            b'A'..=b'Z' => ch - b'A',
            b'a'..=b'z' => ch - b'a' + 26,
            b'0'..=b'9' => ch - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return Err(BAD_IMAGE),
        };
        acc = (acc << 6) | u16::from(digit);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            bytes.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    if acc != 0 {
        return Err(BAD_IMAGE);
    }
    Ok(bytes)
}

fn inline_image(out: &mut Proto, part: &Value, remaining: &mut usize) -> Result {
    *remaining = remaining.checked_sub(1).ok_or(TOO_LARGE)?;
    let source = part.get("source").unwrap_or(part);
    let (mime, data) = if let Some(data) = nonempty(&source["data"]) {
        if part.get("source").is_some() && source["type"] != "base64" {
            return Err(BAD_IMAGE);
        }
        let mime = nonempty(&source["media_type"])
            .or_else(|| nonempty(&source["mimeType"]))
            .or_else(|| nonempty(&source["mime_type"]));
        (mime, data)
    } else {
        let (mime, data) = nonempty(part)
            .or_else(|| nonempty(&part["image_url"]["url"]))
            .or_else(|| nonempty(&part["image_url"]))
            .or_else(|| nonempty(&part["url"]))
            .and_then(|url| url.strip_prefix("data:"))
            .and_then(|url| url.split_once(";base64,"))
            .ok_or(BAD_IMAGE)?;
        (Some(mime), data)
    };
    let bytes = decode_image(data)?;
    let kind = match bytes.as_slice() {
        [0x89, b'P', b'N', b'G', 13, 10, 26, 10, ..] => "image/png",
        [0xff, 0xd8, 0xff, ..] => "image/jpeg",
        [b'G', b'I', b'F', b'8', b'7' | b'9', b'a', ..] => "image/gif",
        b if b.starts_with(b"RIFF") && b.get(8..12) == Some(&b"WEBP"[..]) => "image/webp",
        _ => return Err(BAD_IMAGE),
    };
    if mime.is_some_and(|value| value != kind) {
        return Err(BAD_IMAGE);
    }
    out.message(MESSAGE_IMAGE, |image| {
        image.bytes(1, &bytes)?;
        image.text(2, &Uuid::new_v4().to_string())?;
        image.text(7, kind)
    })
}

fn chat_content(out: &mut Proto, msg: &Value, remaining: &mut usize) -> Result {
    let mut text = Vec::new();
    match &msg["content"] {
        Value::Null => {}
        Value::String(s) => text.push(s.as_str()),
        Value::Array(parts) => {
            for part in parts {
                match part["type"].as_str() {
                    Some("text" | "input_text") => {
                        text.push(part["text"].as_str().ok_or("Invalid Cursor text")?);
                    }
                    Some("image" | "image_url" | "input_image") => {
                        inline_image(out, part, remaining)?;
                    }
                    _ if part.is_string() => text.push(part.as_str().unwrap_or_default()),
                    _ if part.is_null() => continue,
                    _ => return Err("Unsupported Cursor content part"),
                }
            }
        }
        _ => return Err("Unsupported Cursor content"),
    }
    for image in array(&msg["images"])? {
        inline_image(out, image, remaining)?;
    }
    out.text(1, &text.join("\n"))
}

fn chat_result(out: &mut Proto, result: &Value) -> Result {
    let id = nonempty(&result["tool_call_id"]).ok_or("Missing Cursor tool call ID")?;
    let (id, model) = id.split_once("\nmc_").unwrap_or((id, ""));
    let name = nonempty(&result["tool_name"])
        .or_else(|| nonempty(&result["name"]))
        .unwrap_or("tool");
    let (server, selected) = if let Some(rest) = name.strip_prefix("mcp__") {
        rest.split_once("__").unwrap_or(("custom", rest))
    } else if let Some(rest) = name.strip_prefix("mcp_") {
        rest.split_once('_').unwrap_or(("custom", rest))
    } else {
        ("custom", name)
    };
    let full = format!("mcp_{server}_{selected}");
    let args = nonempty(&result["raw_args"]).unwrap_or("{}");
    let content = nonempty(&result["result_content"])
        .or_else(|| nonempty(&result["result"]))
        .unwrap_or_default();
    let index = result["tool_index"]
        .as_u64()
        .or_else(|| result["index"].as_u64())
        .and_then(|n| usize::try_from(n).ok())
        .unwrap_or(1)
        .max(1);
    let model_id = |p: &mut Proto, field| {
        if !model.is_empty() {
            p.text(field, model)?;
        }
        Ok(())
    };
    out.text(1, id)?;
    out.text(2, &full)?;
    out.int(3, index)?;
    model_id(out, 12)?;
    out.text(5, args)?;
    out.message(8, |response| {
        response.int(1, 19)?;
        response.message(28, |mcp| {
            mcp.text(1, selected)?;
            mcp.text(2, content)
        })?;
        response.text(35, id)?;
        model_id(response, 48)?;
        response.int(49, index)
    })?;
    out.message(11, |call| {
        call.int(1, 19)?;
        call.message(27, |params| {
            params.message(1, |tool| {
                tool.text(1, selected)?;
                tool.text(3, args)?;
                tool.text(4, server)
            })
        })?;
        call.text(3, id)?;
        call.text(9, &full)?;
        call.text(10, args)?;
        call.int(48, index)?;
        model_id(call, 49)
    })
}

fn chat_request(
    chat: &mut Proto,
    messages: &[Value],
    model: &str,
    tools: &[Value],
    effort: &str,
    force_agent: bool,
) -> Result {
    let agent = force_agent || !tools.is_empty();
    let mut ids = Proto::default();
    let mut remaining = MAX_IMAGES;
    let has_tools = !tools.is_empty();
    for (i, msg) in messages.iter().enumerate() {
        let role = match msg["role"].as_str() {
            Some("user") => 1,
            Some("assistant") => 2,
            _ => return Err("Invalid Cursor chat role"),
        };
        let id = Uuid::new_v4().to_string();
        chat.message(1, |out| {
            chat_content(out, msg, &mut remaining)?;
            out.int(2, role)?;
            out.text(13, &id)?;
            for result in array(&msg["tool_results"])? {
                out.message(18, |p| chat_result(p, result))?;
            }
            out.int(29, usize::from(has_tools))?;
            out.int(47, if has_tools { 2 } else { 1 })?;
            if has_tools && i + 1 == messages.len() {
                out.bytes(51, &[1])?;
            }
            Ok(())
        })?;
        ids.message(30, |entry| {
            entry.text(1, &id)?;
            entry.int(3, role)
        })?;
    }
    chat.int(2, 1)?;
    chat.bytes(3, &[])?;
    chat.int(4, 1)?;
    chat.message(5, |details| {
        details.text(1, model)?;
        details.bytes(4, &[])
    })?;
    chat.bytes(8, &[])?;
    chat.int(13, 1)?;
    chat.int(19, 1)?;
    chat.text(23, &Uuid::new_v4().to_string())?;
    chat.int(27, usize::from(agent))?;
    if agent {
        chat.bytes(29, &[1])?;
    }
    chat.append(&ids.0)?;
    for item in tools {
        chat.message(34, |out| tool(out, item, false))?;
    }
    chat.int(35, 0)?;
    chat.int(38, 0)?;
    chat.int(46, if agent { 2 } else { 1 })?;
    chat.bytes(47, &[])?;
    chat.int(48, usize::from(!agent))?;
    let level = match effort {
        "medium" => 1,
        "high" => 2,
        _ => 0,
    };
    chat.int(49, level)?;
    chat.int(51, 0)?;
    chat.int(53, 1)?;
    chat.text(54, if agent { "Agent" } else { "Ask" })
}

fn array(value: &Value) -> Result<&[Value]> {
    match value {
        Value::Null => Ok(&[]),
        Value::Array(items) => Ok(items),
        _ => Err("Invalid Cursor messages or tools"),
    }
}

// Expects translated messages; the caller selects the RPC using is_agent_capable_request.
pub(crate) fn build_frame(body: &Value, model: &str, force_agent: bool) -> Result<Vec<u8>> {
    if !body.is_object() {
        return Err("Invalid Cursor request");
    }
    let messages = array(&body["messages"])?;
    let tools = array(&body["tools"])?;
    let agent = is_agent_capable_request(body);
    let mut budget = Budget(MAX_BYTES.checked_sub(model.len()).ok_or(TOO_LARGE)?);
    serde_json::to_writer(&mut budget, body).map_err(|_| TOO_LARGE)?;
    let effort = nonempty(&body["reasoning_effort"]);
    let mut frame = Proto(vec![0; HEADER]);
    frame.message(1, |request| {
        if agent {
            let effort = effort.or_else(|| nonempty(&body["reasoning"]["effort"]));
            agent_run(request, messages, model, tools, effort.unwrap_or_default())
        } else {
            chat_request(
                request,
                messages,
                model,
                tools,
                effort.unwrap_or_default(),
                force_agent,
            )
        }
    })?;
    let size = (frame.0.len() - HEADER) as u32;
    frame.0[1..HEADER].copy_from_slice(&size.to_be_bytes());
    Ok(frame.0)
}
