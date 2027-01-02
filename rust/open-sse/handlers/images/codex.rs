use super::{
    DEADLINE, Error, Failure, HeaderValue, IntoResponse, MAX_RESPONSE, NetworkPolicy, Response,
    Url, Value, invalid, json, output, read,
};
use axum::body::Body;
use futures_util::{Stream, StreamExt};
use tokio::{sync::oneshot, time::Instant};
use uuid::Uuid;

const MODEL: &str = "gpt-6-sol";
const FALLBACK: &str = "gpt-5.6-terra";
const VERSION: &str = "0.177.1";
const ROOT: &str = "https://chatgpt.com/backend-api/codex";
const TOOLS: &[&str] = &[
    "gpt-image-1.5",
    "gpt-image-2",
    "gpt-image-2.5",
    "gpt-image-2.5-flare",
    "gpt-image-2.5-sunburst",
    "gpt-image-2.6-flare",
    "gpt-image-2.6-sunburst",
];
fn claims(token: &Value) -> Option<Value> {
    let mut parts = token.as_str()?.split('.');
    parts.next()?;
    let encoded = parts.next()?;
    parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    let bytes = output::decode(&encoded.replace('-', "+").replace('_', "/"))?;
    serde_json::from_slice::<Value>(&bytes)
        .ok()?
        .get("https://api.openai.com/auth")
        .cloned()
}
pub(super) fn entitled(account: &Value) -> bool {
    for key in ["accessToken", "idToken"] {
        if let Some(v) = claims(&account[key])
            && let Some(plan) = v["chatgpt_plan_type"].as_str().filter(|s| !s.is_empty())
        {
            return plan != "free";
        }
    }
    account["providerSpecificData"]["chatgptPlanType"] != "free"
}
fn field<'a>(body: &'a Value, key: &str, default: &'a str) -> &'a str {
    body[key]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or(default)
}
pub(super) fn native(model: &str, b: &Value) -> bool {
    TOOLS.contains(&model)
        && (b["n"].is_null() || super::super::safe_count(&b["n"]) == Some(1))
        && field(b, "size", "auto") == "auto"
        && field(b, "output_format", "png").eq_ignore_ascii_case("png")
        && matches!(field(b, "background", "auto"), "auto" | "opaque")
        && matches!(
            field(b, "quality", "auto"),
            "auto" | "low" | "medium" | "high"
        )
        && b["output_compression"].is_null()
}
pub(super) fn payload(model: &str, b: &Value) -> Value {
    let refs: Vec<_> = b["images"]
        .as_array()
        .into_iter()
        .flatten()
        .chain(b.get("image"))
        .filter_map(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(super::image_ref)
        .collect();
    if native(model, b) {
        let mut req = json!({"model":model,"prompt":b["prompt"],"n":1,"size":"auto","quality":field(b,"quality","auto"),"background":field(b,"background","auto")});
        let edit = b["images"].as_array().is_some_and(|items| !items.is_empty())
            || (!b["image"].is_null()
                && b["image"] != ""
                && b["image"] != false
                && b["image"].as_f64() != Some(0.0));
        if !edit {
            req["output_format"] = "png".into()
        } else {
            req["images"] = refs
                .into_iter()
                .map(|url| json!({"image_url":url}))
                .collect()
        }
        return req;
    }
    let hosted = TOOLS.contains(&model);
    let mut tool = json!({"type":"image_generation","output_format":field(b,"output_format","png").to_ascii_lowercase()});
    if hosted {
        tool["model"] = model.into();
        tool["action"] = if refs.is_empty() { "generate" } else { "edit" }.into();
    }
    for key in ["size", "quality", "background"] {
        if !field(b, key, "").is_empty() {
            tool[key] = b[key].clone()
        }
    }
    let mut content = vec![];
    for (i, url) in refs.into_iter().enumerate() {
        content.push(json!({"type":"input_text","text":format!("<image name=image{}>",i+1)}));
        content.push(
            json!({"type":"input_image","image_url":url,"detail":field(b,"image_detail","high")}),
        );
        content.push(json!({"type":"input_text","text":"</image>"}));
    }
    content.push(json!({"type":"input_text","text":b["prompt"]}));
    let main = if hosted {
        MODEL
    } else {
        model.strip_suffix("-image").unwrap_or(model)
    };
    let choice = if hosted {
        json!({"type":"image_generation"})
    } else {
        json!("auto")
    };
    json!({"model":main,"instructions":"","input":[{"type":"message","role":"user","content":content}],"tools":[tool],"tool_choice":choice,"parallel_tool_calls":false,"prompt_cache_key":Uuid::new_v4().to_string(),"stream":true,"store":false,"reasoning":null})
}
pub(super) async fn send(
    mut body: Value,
    a: &Value,
    policy: &NetworkPolicy<'_>,
) -> Result<reqwest::Response, Error> {
    let unavailable = || Error::Stop(Failure(503, "Codex unavailable".into()));
    let native = body.get("prompt").is_some();
    let path = if !native {
        "responses"
    } else if body["images"].is_array() {
        "images/edits"
    } else {
        "images/generations"
    };
    let url = Url::parse(&format!("{ROOT}/{path}")).map_err(|_| unavailable())?;
    let token = a["accessToken"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| Error::Rejected(Failure(401, "Missing Codex credentials".into())))?;
    let id_claims = claims(&a["idToken"]).unwrap_or_default();
    let id = field(
        &a["providerSpecificData"],
        "chatgptAccountId",
        field(&id_claims, "chatgpt_account_id", ""),
    );
    let mut account = HeaderValue::from_str(id).map_err(|_| unavailable())?;
    account.set_sensitive(true);
    loop {
        let res = crate::open_sse::lib::provider_request(reqwest::Method::POST, &url, policy, true)
            .await.map_err(|_| unavailable())?
            .bearer_auth(token)
            .header("chatgpt-account-id", account.clone())
            .header(
                "accept",
                if native {
                    "application/json"
                } else {
                    "text/event-stream, application/json"
                },
            )
            .header("originator", "codex_cli_rs")
            .header("version", VERSION)
            .header("user-agent", format!("codex_cli_rs/{VERSION}"))
            .header("session_id", Uuid::new_v4().to_string())
            .header("x-client-request-id", Uuid::new_v4().to_string())
            .json(&body)
            .send()
            .await
            .map_err(|_| unavailable())?;
        if res.status() != 400 || body["model"] != MODEL || body["tools"][0]["model"].is_null() {
            return Ok(res);
        }
        if !String::from_utf8_lossy(&read(res).await?)
            .to_ascii_lowercase()
            .contains("model is not supported when using codex")
        {
            return Err(Error::Stop(Failure(
                400,
                "Upstream image request failed".into(),
            )));
        }
        body["model"] = FALLBACK.into();
    }
}
fn failed(event: &str) -> bool {
    matches!(event, "error" | "response.failed" | "response.cancelled" | "response.canceled" | "response.error")
}
fn check_result(value: &Value) -> Result<(), Error> {
    if output::has_error(&value["error"])
        || failed(field(value, "type", ""))
        || matches!(value["status"].as_str(), Some("failed" | "cancelled" | "canceled" | "error"))
    {
        return Err(invalid());
    }
    Ok(())
}
fn complete_item(item: &Value) -> bool {
    check_result(item).is_ok()
        && item["type"] != "response.incomplete"
        && (item.get("status").is_none() || item["status"] == "completed")
}
fn take_image(item: &mut Value, image: &mut Option<Value>, incomplete: bool) {
    if item["type"] == "image_generation_call"
        && complete_item(item)
        && (!incomplete || item["status"] == "completed")
        && output::decode(field(item, "result", "")).is_some()
    {
        *image = Some(item["result"].take());
    }
}
pub(super) fn native_result(mut raw: Value) -> Result<Value, Error> {
    check_result(&raw)?;
    check_result(&raw["response"])?;
    let preview = |value: &Value| {
        let kind = field(value, "type", "");
        matches!(kind, "preview" | "partial_image") || kind.ends_with(".partial_image")
    };
    let mut incomplete = false;
    for envelope in [&raw, &raw["response"]] {
        if preview(envelope) {
            return Err(invalid());
        }
        incomplete |= envelope["type"] == "response.incomplete" || envelope["status"] == "incomplete";
    }
    if let Some(items) = raw["data"].as_array_mut() {
        items.retain_mut(|item| {
            if output::has_error(&item["error"]) {
                // Keep errors in sequence without exposing a failed image as usable data.
                if let Some(fields) = item.as_object_mut() {
                    fields.retain(|key, _| key == "error" || key == "revised_prompt");
                }
                return true;
            }
            complete_item(item)
                && !preview(item)
                && (!incomplete || item["status"] == "completed")
                && match item["b64_json"].as_str().filter(|s| !s.is_empty()) {
                    Some(b64) => output::decode(b64).is_some(),
                    None => !field(item, "url", "").trim().is_empty(),
                }
        });
    }
    if !output::has_image(&raw) {
        return Err(invalid());
    }
    let created = raw["created"]
        .as_i64()
        .unwrap_or_else(|| chrono::Utc::now().timestamp());
    let mut out = json!({"created":created});
    out["data"] = raw["data"].take();
    if output::usage(&raw)["prompt_tokens"].is_number() {
        out["usage"] = raw["usage"].take()
    }
    Ok(out)
}
enum Event {
    Progress(Value),
    Partial(Value),
    Done(Value),
}
fn events(mut response: reqwest::Response) -> impl Stream<Item = Result<Event, Error>> {
    async_stream::try_stream! {
        let mut received=0usize;let mut line=Vec::new();let mut name=String::new();let mut data=String::new();
        let mut image = None;
        let mut confirmed = None;
        let mut usage = Value::Null;
        let mut last = None::<Instant>;
        let mut eof = false;
        while !eof {
            let chunk = response.chunk().await.map_err(|_|invalid())?;
            let bytes = match chunk.as_deref() {
                Some(bytes) => {
                    received = received.saturating_add(bytes.len());
                    if received > MAX_RESPONSE { Err(invalid())?; }
                    bytes
                }
                None => {
                    // Flush the final line and event without counting synthetic delimiters.
                    eof = true;
                    &b"\n\n"[..]
                }
            };
            for part in bytes.split_inclusive(|b|*b==b'\n'){
                line.extend_from_slice(part);if !part.ends_with(b"\n"){continue}
                let text=std::str::from_utf8(&line).map_err(|_|invalid())?.trim_end_matches(['\r','\n']);
                if let Some(s)=text.strip_prefix("event:"){name=s.trim().to_owned()}
                else if let Some(s)=text.strip_prefix("data:"){data.push_str(s.trim())}
                else if text.is_empty(){
                    let event=std::mem::take(&mut name);let raw=std::mem::take(&mut data);
                    if failed(&event){Err(invalid())?;}
                    let mut v = match raw.as_str() {
                        "[DONE]" => {
                            if image.is_some() { confirmed = image.take(); }
                            Value::Null
                        }
                        "" | "ping" | "keepalive" | "keep-alive" => Value::Null,
                        s if s.starts_with('{') => serde_json::from_str::<Value>(s).map_err(|_|invalid())?,
                        _ => Err(invalid())?,
                    };
                    check_result(&v)?;
                    check_result(&v["response"])?;
                    let event = if event.is_empty() { field(&v,"type","").to_owned() } else { event };
                    if event.starts_with("response.") && event.len()<128 && event.bytes().all(|c|c.is_ascii_alphanumeric() || b"._".contains(&c)) && last.is_none_or(|t|t.elapsed()>=std::time::Duration::from_millis(200)){
                        last=Some(Instant::now());yield Event::Progress(json!({"stage":event,"bytesReceived":received}));
                    }
                    match event.as_str() {
                        "response.image_generation_call.partial_image" => {
                            if !v.is_object() { Err(invalid())?; }
                            if !field(&v,"partial_image_b64","").is_empty() {
                                yield Event::Partial(json!({"b64_json":v["partial_image_b64"],"index":v["partial_image_index"]}));
                            }
                        }
                        "response.output_item.done" => {
                            if !v.is_object() { Err(invalid())?; }
                            take_image(&mut v["item"], &mut image, false);
                        }
                        "response.completed" | "response.done" | "response.incomplete" => {
                            if !v.is_object() { Err(invalid())?; }
                            let incomplete = event == "response.incomplete" || v["type"] == "response.incomplete"
                                || v["status"] == "incomplete" || v["response"]["status"] == "incomplete";
                            for path in ["/response/usage", "/usage"] {
                                let Some(u) = v.pointer_mut(path) else { continue };
                                let mut candidate = json!({"usage": u.take()});
                                if output::usage(&candidate)["prompt_tokens"].is_number() {
                                    usage = candidate["usage"].take();
                                    break;
                                }
                            }
                            let path = if v["response"]["output"].is_array() { "/response/output" } else { "/output" };
                            for item in v.pointer_mut(path).and_then(Value::as_array_mut).into_iter().flatten() {
                                take_image(item, &mut image, incomplete);
                            }
                            if image.is_some() { confirmed = image.take(); }
                        }
                        _ => {}
                    }
                }
                line.clear();
            }
        }
        // Only a response terminal confirms an image; keep checking for late stream errors.
        let b64 = confirmed.ok_or_else(invalid)?;
        let mut result = json!({"created":chrono::Utc::now().timestamp(),"data":[{}]});
        result["data"][0]["b64_json"] = b64;
        if !usage.is_null() { result["usage"] = usage; }
        yield Event::Done(result);
    }
}
pub(super) async fn collect(response: reqwest::Response) -> Result<Value, Error> {
    let mut events = Box::pin(events(response));
    while let Some(event) = events.next().await {
        if let Event::Done(v) = event? {
            return Ok(v);
        }
    }
    Err(invalid())
}
fn frame(event: &str, data: Value) -> String {
    format!("event: {event}\ndata: {data}\n\n")
}
fn sse(body: Body) -> Response {
    (
        [
            ("content-type", "text/event-stream"),
            ("cache-control", "no-cache, no-transform"),
            ("access-control-allow-origin", "*"),
            ("x-accel-buffering", "no"),
        ],
        body,
    )
        .into_response()
}
async fn done(v: Value, tx: super::Completion) -> String {
    let (ack, written) = oneshot::channel();
    if tx.send((output::usage(&v), ack)).is_err() || written.await.is_err() {
        tracing::error!("Image usage task failed");
    }
    frame("done", v)
}
pub(super) fn native_stream(v: Value, tx: super::Completion) -> Response {
    // The JSON image is complete even if the client never polls the SSE body.
    let (ack, written) = oneshot::channel();
    if tx.send((output::usage(&v), ack)).is_err() {
        tracing::error!("Image usage task failed");
    }
    sse(Body::from_stream(futures_util::stream::once(async move {
        if written.await.is_err() {
            tracing::error!("Image usage acknowledgement failed");
        }
        Ok::<_, std::convert::Infallible>(frame("done", v))
    })))
}
pub(super) fn stream(response: reqwest::Response, tx: super::Completion) -> Response {
    let deadline = Instant::now() + DEADLINE;
    let body = async_stream::stream! {
        let mut events=Box::pin(events(response));
        loop {
            let item=match tokio::time::timeout_at(deadline,events.next()).await{
                Ok(Some(Ok(Event::Progress(v))))=>frame("progress",v),
                Ok(Some(Ok(Event::Partial(v))))=>frame("partial_image",v),
                Ok(Some(Ok(Event::Done(v))))=>{yield Ok::<_,std::convert::Infallible>(done(v,tx).await);break;},
                _=>{yield Ok(frame("error",json!({"message":"Codex image stream failed"})));break;}
            };
            yield Ok(item);
        }
    };
    sse(Body::from_stream(body))
}
pub(super) fn headers(response: &mut Response, tokens: &Value, usage: &Value) {
    let mut names = vec![];
    for (name, count) in [
        ("x-usage-prompt-tokens", &tokens["prompt_tokens"]),
        ("x-usage-completion-tokens", &tokens["completion_tokens"]),
        ("x-usage-total-tokens", &usage["total_tokens"]),
    ] {
        if let Some(n) = count.as_u64().filter(|n| *n < (1 << 53)) {
            response.headers_mut().insert(name, HeaderValue::from(n));
            names.push(name);
        }
    }
    if !names.is_empty()
        && let Ok(value) = HeaderValue::from_str(&names.join(", "))
    {
        response
            .headers_mut()
            .insert("access-control-expose-headers", value);
    }
}
