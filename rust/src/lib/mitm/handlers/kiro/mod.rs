// Port of src/mitm/handlers/kiro.js — Kiro IDE speaks AWS CodeWhisperer JSON
// requests and expects AWS EventStream binary responses; this translates
// both directions against 9Router's own OpenAI-shaped /v1/chat/completions.
mod event_stream;
mod translate;

pub(crate) use translate::{
    code_whisperer_to_messages, convert_openai_chunk, extract_tools, is_binary_event_stream,
    KiroState,
};
