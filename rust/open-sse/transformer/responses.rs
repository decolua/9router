use super::*;
pub(super) use crate::open_sse::translator::response::responses::event_kind;
use crate::open_sse::translator::response::responses::{Incoming, Outgoing};
#[derive(Default)]
pub(super) enum Route {
    #[default]
    Off,
    Native,
    Incoming(Incoming),
    Outgoing(Box<Outgoing>),
}
impl Route {
    pub(super) fn new(source: RequestFormat, target: RequestFormat, body: &Value) -> Self {
        use RequestFormat::Responses;
        match (source, target) {
            (Responses, Responses) => Self::Native,
            (Responses, _) => Self::Outgoing(Box::new(Outgoing::new(body))),
            (RequestFormat::Claude, Responses) => Self::Incoming(Incoming::for_claude()),
            (RequestFormat::OpenAi, Responses) => Self::Incoming(Incoming::for_openai()),
            (_, Responses) => Self::Incoming(Incoming::default()),
            _ => Self::Off,
        }
    }
    pub(super) fn sends(&self) -> bool {
        matches!(self, Self::Native | Self::Outgoing(_))
    }
}
pub(super) fn disconnected() -> Value {
    json!({"type":"response.failed","response":{
        "id":format!("resp_{}", now_ms()),"status":"failed",
        "error":{"type":"stream_error","code":"stream_disconnected",
            "message":"stream closed before response.completed"}
    }})
}
pub(super) fn error(e: &Value) -> String {
    let err = &e["error"];
    let payload =
        json!({"type":"error","code":err["code"],"message":err["message"],"param":err["param"]});
    format!("event: error\ndata: {payload}\n\n")
}
impl ChatStream {
    pub(super) fn emit_response(&mut self, out: &mut String, e: Value) {
        if matches!(self.responses, Route::Native) {
            if matches!(event_kind("", &e), "response.completed" | "response.done" | "response.incomplete") {
                let usage = e["response"].get("usage").filter(|v| v.is_object()).unwrap_or(&e["usage"]);
                merge_usage(&mut self.usage, usage);
            } else if e["usage"]["prompt_tokens"].is_u64() {
                merge_usage(&mut self.usage, &e["usage"]);
            }
            // Responses input already includes cache reads, even without a breakdown.
            if let Some(usage) = self.usage.as_mut().and_then(Value::as_object_mut) {
                usage.remove("cache_read_input_tokens");
            }
        }
        let Some(kind) = e["type"].as_str().filter(|k| {
            !k.is_empty()
                && k.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
        }) else {
            return;
        };
        out.push_str(&format!("event: {kind}\ndata: {e}\n\n"));
    }
    pub(super) fn end_responses(&mut self, out: &mut String) {
        match &mut self.responses {
            Route::Incoming(state) => {
                if let Some(chunk) = state.finish() {
                    self.dispatch_chat(out, chunk)
                }
            }
            Route::Outgoing(state) => {
                for event in state.finish() {
                    self.emit_response(out, event)
                }
            }
            _ => {}
        }
    }
}
#[derive(Default)]
pub(super) struct Collector {
    saw_event: bool,
    lone_cancellation: bool,
    response: Value,
    items: BTreeMap<u64, Value>,
    error: Option<Value>,
    usage: Option<Value>,
}
impl Collector {
    pub(super) fn add(&mut self, mut e: Value) {
        let kind = event_kind("", &e);
        let cancelled = [&e["response"]["status"], &e["status"]]
            .into_iter()
            .filter_map(Value::as_str)
            .find(|s| matches!(*s, "cancelled" | "canceled"));
        if matches!(kind, "error" | "response.failed") {
            merge_usage(&mut self.usage, &e["response"]["usage"]);
            self.error = Incoming::default().push(e);
            if let Some(error) = &mut self.error {
                error["status"] = "failed".into();
            }
            return;
        }
        if self.lone_cancellation
            || matches!(self.response["status"].as_str(), Some("cancelled" | "canceled"))
        {
            return;
        }
        self.lone_cancellation =
            !self.saw_event && matches!(kind, "response.cancelled" | "response.canceled");
        self.saw_event = true;
        if self.lone_cancellation {
            // Node treats a lone cancellation as a received frame, not a completion.
            self.response = json!({"created_at": now_ms() / 1000});
            return;
        }
        match kind {
            "response.created"
            | "response.in_progress"
            | "response.cancelled"
            | "response.canceled"
            | "response.incomplete"
            | "response.completed"
            | "response.done" => {
                if !matches!(kind, "response.created" | "response.in_progress") {
                    self.record_usage(&e["response"]["usage"]);
                }
                // Late counters and ordered items must not turn an incomplete result into a stop.
                if self.response["status"] == "incomplete"
                    && cancelled.is_none()
                    && !matches!(kind, "response.cancelled" | "response.canceled")
                {
                    return;
                }
                if let Some(o) = e["response"].as_object() {
                    for (k, v) in o {
                        if matches!(k.as_str(), "id" | "created_at") && kind != "response.created" {
                            continue;
                        }
                        if k != "output" && k != "usage" && k != "status" {
                            self.response[k.as_str()] = v.clone();
                        }
                    }
                }
                if !matches!(kind, "response.created" | "response.in_progress") {
                    self.response["status"] = cancelled
                        .unwrap_or(match kind {
                            "response.cancelled" => "cancelled",
                            "response.canceled" => "canceled",
                            "response.incomplete" => "incomplete",
                            _ => "completed",
                        })
                        .into();
                    if kind == "response.incomplete"
                        && self.response["incomplete_details"].is_null()
                    {
                        self.response["incomplete_details"] = e["incomplete_details"].clone();
                    }
                }
            }
            "response.output_item.done" if e["item"].is_object() => {
                let index = &e["output_index"];
                let i = if index.is_null() {
                    0
                } else if let Some(i) = index.as_u64() {
                    i
                } else {
                    self.error = Some(
                        json!({"error":{"type":"server_error","message":"Invalid upstream output index","code":"bad_gateway"}}),
                    );
                    return;
                };
                self.items.insert(i, e["item"].take());
            }
            "response.output_item.added"
            | "response.output_text.delta"
            | "response.reasoning_summary_text.delta"
            | "response.function_call_arguments.delta"
            | "response.custom_tool_call_input.delta" => {
                if self.response.is_null() {
                    self.response = json!({});
                }
            }
            _ => {}
        }
    }
    fn record_usage(&mut self, usage: &Value) {
        // Each terminal usage is a full snapshot, not a cumulative maximum.
        if usage.is_object() {
            self.usage = Some(crate::open_sse::translator::response::responses::response_snapshot(usage));
        }
    }
    pub(super) fn finish(mut self, model: &str) -> Option<Value> {
        // Sorted unique indices make the last index minus (count - 1) the total gap count.
        const MAX_OUTPUT_GAPS: u64 = 1024;
        if let Some((&last, _)) = self.items.last_key_value() {
            let gaps = last - (self.items.len() - 1) as u64;
            if self.error.is_none() && (gaps > MAX_OUTPUT_GAPS || last >= usize::MAX as u64) {
                self.error = Some(
                    json!({"error":{"type":"server_error","message":"Upstream response too large","code":"bad_gateway"}}),
                );
            }
        }
        if let Some(mut error) = self.error {
            if let Some(usage) = self.usage {
                error["usage"] = usage;
            }
            return Some(error);
        }
        if self.items.is_empty() && self.response.is_null() {
            return None;
        }
        let mut output = Vec::with_capacity(self.items.len());
        for (index, item) in self.items {
            output.resize_with(
                index as usize,
                || json!({"type":"message","content":[],"role":"assistant"}),
            );
            output.push(item);
        }
        let completed = self.response["status"] == "completed";
        output.retain(|item| {
            !matches!(
                item["type"].as_str(),
                Some("function_call" | "custom_tool_call")
            ) || (completed && (item["status"].is_null() || item["status"] == "completed"))
        });
        self.response["output"] = Value::Array(output);
        if self.lone_cancellation || self.response["id"].as_str().is_none_or(str::is_empty) {
            let mut random = uuid::Uuid::new_v4().as_u128();
            let suffix: String = (0..6)
                .map(|_| {
                    let digit = (random % 36) as u32;
                    random /= 36;
                    char::from_digit(digit, 36).unwrap()
                })
                .collect();
            self.response["id"] = format!("resp_{}_{suffix}", now_ms()).into();
        }
        if !self.lone_cancellation && self.response["model"].is_null() {
            self.response["model"] = model.into()
        }
        if self.response["status"].is_null() {
            self.response["status"] = "in_progress".into()
        }
        self.response["usage"] = self
            .usage
            .unwrap_or_else(|| json!({"input_tokens": 0, "output_tokens": 0, "total_tokens": 0}));
        self.response["object"] = "response".into();
        Some(self.response)
    }
}
