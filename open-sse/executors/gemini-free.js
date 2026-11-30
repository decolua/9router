// Gemini Free — anonymous Gemini web chat.
//
// Two upstreams:
//   1. signed-in cookie present -> GeminiWebExecutor (full model set, thinking)
//   2. no cookie -> public relay (/api/chat/stream) that speaks the web endpoint
//      for us; gemini.google.com 429s raw datacenter IPs, the relay does not.
//
// Relay wire format: SSE of `{"type":"chunk","text":...}` / `{"type":"done"}`.
// ponytail: no tool-call bridge here — the relay is text-only. Add a prompt-encoded
// tool bridge (webCookieToolBridge.js) when an agent client needs function calls.

import { GeminiWebExecutor } from "./gemini-web.js";
import { BaseExecutor } from "./base.js";
import { errorResponse } from "../utils/error.js";

const HYBRID_URL = process.env.GEMINI_FREE_URL || "https://leovandyz.web.id/api/chat/stream";
const DEFAULT_MODEL = "gemini-3.1-flash-lite";

// Relay only honours the 3.1 family; older ids are mapped onto it.
const UPSTREAM_ALIAS = {
  "gemini-2.5-pro": "gemini-3.1-pro",
  "gemini-2.5-flash": "gemini-3.1-flash",
};

const KNOWN = new Set([
  "gemini-3.1-pro",
  "gemini-3.1-flash",
  "gemini-3.1-flash-lite",
  "gemini-2.5-pro",
  "gemini-2.5-flash",
  "gemini-2.0-flash-thinking",
]);

function contentTypeToText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === "string" ? p : p?.type === "text" ? String(p.text || "") : ""))
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function toUpstreamMessages(bodyObj) {
  const out = [];
  if (typeof bodyObj.prompt === "string" && bodyObj.prompt.trim()) {
    out.push({ role: "user", content: bodyObj.prompt });
  }
  const list = Array.isArray(bodyObj.messages) ? bodyObj.messages : [];
  for (const m of list) {
    const text = contentTypeToText(m?.content);
    if (!text) continue;
    const role = m.role === "assistant" ? "assistant" : m.role === "system" ? "system" : "user";
    out.push({ role, content: text });
  }
  return out;
}

function sseStream(upstream, model, signal) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const id = `chatcmpl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const created = Math.floor(Date.now() / 1000);

  return new ReadableStream({
    async start(controller) {
      const emit = (obj) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
      const chunk = (delta, finish = null) =>
        emit({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finish }] });

      let roleSent = false;
      let text = "";
      let closed = false;
      const finish = () => {
        if (closed) return;
        closed = true;
        chunk({}, "stop");
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      };

      const onData = (payload) => {
        let msg;
        try {
          msg = JSON.parse(payload);
        } catch {
          return;
        }
        if (msg.type === "chunk" && typeof msg.text === "string" && msg.text) {
          if (!roleSent) {
            roleSent = true;
            chunk({ role: "assistant", content: "" });
          }
          text += msg.text;
          chunk({ content: msg.text });
        } else if (msg.type === "error") {
          if (!roleSent) {
            roleSent = true;
            chunk({ role: "assistant", content: "" });
          }
          chunk({ content: `\n[upstream error] ${msg.message || "unknown"}` });
        } else if (msg.type === "done") {
          finish();
        }
      };

      try {
        const reader = upstream.body.getReader();
        let buf = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = buf.indexOf("\n\n")) >= 0) {
            const frame = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const line = frame.split("\n").find((l) => l.startsWith("data:"));
            if (line) onData(line.slice(5).trim());
          }
        }
      } catch {
        // aborted / relay cut: emit whatever text we already forwarded
      } finally {
        finish();
      }
    },
    cancel(reason) {
      try {
        signal?.dispatchEvent?.(new Event("abort"));
      } catch {}
      upstream?.body?.cancel?.(reason).catch?.(() => {});
    },
  });
}

export class GeminiFreeExecutor extends BaseExecutor {
  constructor() {
    super("gemini-free", { baseUrl: HYBRID_URL, noAuth: true });
    this.cookieExecutor = new GeminiWebExecutor();
  }

  async testConnection() {
    try {
      const r = await fetch(HYBRID_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: DEFAULT_MODEL, messages: [{ role: "user", content: "ping" }], stream: false }),
        signal: AbortSignal.timeout(20000),
      });
      return r.ok;
    } catch {
      return false;
    }
  }

  async execute({ model, body, stream, credentials, signal, log, proxyOptions = null }) {
    const raw = credentials?.apiKey || credentials?.cookie || "";
    if (raw) {
      return this.cookieExecutor.execute({ model, body, stream, credentials, signal, log, proxyOptions });
    }

    const bodyObj = body || {};
    const wanted = String(model || bodyObj.model || DEFAULT_MODEL).replace(/^.*\//, "");
    const upstreamModel = KNOWN.has(wanted) ? UPSTREAM_ALIAS[wanted] || wanted : DEFAULT_MODEL;
    const messages = toUpstreamMessages(bodyObj);
    if (messages.length === 0) {
      return { response: errorResponse(400, "Gemini Free: empty messages"), url: HYBRID_URL, headers: {}, transformedBody: body };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120000);
    if (signal) signal.addEventListener("abort", () => controller.abort(), { once: true });

    let resp;
    try {
      resp = await fetch(HYBRID_URL, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "text/event-stream" },
        body: JSON.stringify({ model: upstreamModel, messages, stream: true }),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      return {
        response: errorResponse(502, `Gemini Free relay unreachable: ${err?.message || err}`),
        url: HYBRID_URL,
        headers: {},
        transformedBody: body,
      };
    }

    if (!resp.ok || !resp.body) {
      const text = await resp.text().catch(() => "");
      clearTimeout(timer);
      log?.error?.("GEMINI-FREE", `${resp.status}: ${text.slice(0, 200)}`);
      return {
        response: errorResponse(resp.status === 429 ? 429 : 502, `Gemini Free upstream ${resp.status}: ${text.slice(0, 200)}`),
        url: HYBRID_URL,
        headers: {},
        transformedBody: body,
      };
    }

    if (stream) {
      return {
        response: new Response(sseStream(resp, upstreamModel, controller), {
          status: 200,
          headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" },
        }),
        url: HYBRID_URL,
        headers: {},
        transformedBody: body,
      };
    }

    // Non-streaming: drain the relay SSE and answer with one completion.
    let text = "";
    try {
      const raw2 = await resp.text();
      for (const frame of raw2.split("\n\n")) {
        const line = frame.split("\n").find((l) => l.startsWith("data:"));
        if (!line) continue;
        try {
          const msg = JSON.parse(line.slice(5).trim());
          if (msg.type === "chunk") text += msg.text || "";
        } catch {}
      }
    } catch {}
    clearTimeout(timer);

    return {
      response: new Response(
        JSON.stringify({
          id: `chatcmpl-${Date.now()}`,
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: upstreamModel,
          choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      ),
      url: HYBRID_URL,
      headers: {},
      transformedBody: body,
    };
  }
}

export default GeminiFreeExecutor;
