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

// Preset numbers 1-6 (legacy bot contract) and every id we advertise.
const PRESETS = {
  1: "gemini-3.1-pro",
  2: "gemini-3.1-flash",
  3: "gemini-3.1-flash-lite",
  4: "gemini-2.5-pro",
  5: "gemini-2.5-flash",
  6: "gemini-2.0-flash-thinking",
};

const KNOWN = new Set(Object.values(PRESETS));

const DEFAULT_SYSTEM = {
  "gemini-3.1-pro": "You are Google Gemini 3.1 Pro. Provide deep, accurate, and comprehensive responses.",
  "gemini-3.1-flash": "You are Google Gemini 3.1 Flash. Respond quickly, clearly, and accurately.",
};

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

// OpenAI image parts -> relay attachments (data URI passed straight through;
// remote URLs left for the relay to fetch).
function imagesFromContent(content) {
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const part of content) {
    if (part?.type !== "image_url" && part?.type !== "image") continue;
    const url = part.image_url?.url || part.image_url || part.url || part.dataUri || "";
    if (!url || typeof url !== "string") continue;
    const mime = url.startsWith("data:")
      ? url.slice(5, url.indexOf(";")) || "image/jpeg"
      : "image/jpeg";
    out.push({ type: "image", url, dataUri: url, mimeType: mime });
  }
  return out;
}

// Split an OpenAI body into what the relay expects:
// {messages, systemInstruction, webSearch, customModelId}
function toUpstreamPayload(bodyObj) {
  const system = [];
  const messages = [];

  if (typeof bodyObj.prompt === "string" && bodyObj.prompt.trim()) {
    messages.push({ role: "user", content: bodyObj.prompt, attachments: [] });
  }
  for (const m of Array.isArray(bodyObj.messages) ? bodyObj.messages : []) {
    const text = contentTypeToText(m?.content);
    if (m?.role === "system") {
      if (text.trim()) system.push(text.trim());
      continue;
    }
    const attachments = imagesFromContent(m?.content);
    if (!text && attachments.length === 0) continue;
    messages.push({
      role: m?.role === "assistant" ? "assistant" : "user",
      content: text,
      attachments,
    });
  }

  if (typeof bodyObj.system === "string" && bodyObj.system.trim()) system.push(bodyObj.system.trim());
  else if (Array.isArray(bodyObj.system)) {
    const t = contentTypeToText(bodyObj.system);
    if (t.trim()) system.push(t.trim());
  }

  const webSearch =
    bodyObj.webSearch === true ||
    bodyObj.web_search === true ||
    (Array.isArray(bodyObj.tools) &&
      bodyObj.tools.some((t) =>
        String(t?.type || t?.function?.name || "").includes("web_search")
      ));

  return { messages, systemInstruction: system.join("\n\n"), webSearch };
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
    // Accept preset numbers (1-6), known ids, or any custom id (relay clamps
    // unknown ids onto flash-lite and echoes customModelId back).
    const rawModel = String(model || bodyObj.model || DEFAULT_MODEL).replace(/^.*\//, "").trim();
    const wanted = PRESETS[rawModel] || rawModel;
    const upstreamModel = KNOWN.has(wanted) ? UPSTREAM_ALIAS[wanted] || wanted : DEFAULT_MODEL;
    const { messages, systemInstruction, webSearch } = toUpstreamPayload(bodyObj);
    if (messages.length === 0) {
      return { response: errorResponse(400, "Gemini Free: empty messages"), url: HYBRID_URL, headers: {}, transformedBody: body };
    }
    const system = [DEFAULT_SYSTEM[wanted], systemInstruction].filter(Boolean).join("\n\n");

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120000);
    if (signal) signal.addEventListener("abort", () => controller.abort(), { once: true });

    let resp;
    try {
      resp = await fetch(HYBRID_URL, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "text/event-stream" },
        body: JSON.stringify({
          model: upstreamModel,
          messages,
          stream: true,
          customModelId: wanted,
          ...(system ? { systemInstruction: system } : {}),
          ...(webSearch ? { webSearch: true } : {}),
        }),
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
