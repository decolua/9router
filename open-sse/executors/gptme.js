// GPT.me (keyless web chat) executor.
//
// UPSTREAM (reverse-engineered from https://gpt.me/assets/chat/{chat.js,core.js,tool.js})
//
//   POST https://gpt.me/api/chat   {"model","role","messages"}   -> OpenAI-style SSE
//   POST https://gpt.me/api/chat?unlock=1                        -> +5 bonus messages
//   GET  https://gpt.me/api/chat?credits=1                       -> {"credits":N,"bonus":"..."}
//
// Three things make this endpoint different from a normal OpenAI-compatible
// provider and each one is handled below:
//
// 1. NO AUTH AT ALL. No bearer, no cookie, no client signature; Origin/Referer
//    and a browser UA are the only expectations. The gate is a per-egress-IP
//    daily allowance: 5 messages per UTC day, +5 once via ?unlock=1, then
//    HTTP 429 {"error":{"code":"limit"}}. A per-minute limiter answers
//    {"error":{"code":"rate"}} instead; that one is worth a short retry on the
//    same IP, while "limit" needs a different IP.
//
// 2. THE SYSTEM PROMPT IS A TOP-LEVEL `role` STRING, NOT A MESSAGE. `messages`
//    carries only user/assistant turns (image parts allowed), so every system
//    message is folded into `role`. The server prepends its own product prompt
//    on top of it.
//
// 3. NO NATIVE TOOL CALLING. As with the other web-cookie providers, the OpenAI
//    `tools` array is encoded into the `role` text and the reply is parsed back
//    into standard `tool_calls` (webCookieToolBridge.js), so an agent loop sees
//    ordinary OpenAI output.
//
// gpt-6-sol is advertised on the site but answers 403 model_locked to the web
// chat (app-only), so it is refused here too instead of being routed and
// burning a request.

import { BaseExecutor } from "./base.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { estimateInputTokens, estimateOutputTokens } from "../utils/usageTracking.js";
import { FORMATS } from "../translator/formats.js";
import {
  buildToolInstructions,
  buildToolReminder,
  emitToolCallChunks,
  hasTools,
  parseToolCallReply,
  selectableTools,
} from "./webCookieToolBridge.js";

const GPTME_URL = "https://gpt.me/api/chat";
const DEFAULT_MODEL = "gpt-6-luna";
const LOCKED_MODEL = "gpt-6-sol";
const KNOWN_MODELS = new Set(["gpt-6-luna", "gpt-6-1-terra", "gpt-6-sol"]);
const MODEL_ALIASES = {
  luna: "gpt-6-luna",
  "gpt-6": "gpt-6-luna",
  "gpt-6.0": "gpt-6-luna",
  terra: "gpt-6-1-terra",
  "gpt-6.1": "gpt-6-1-terra",
  "gpt-6.1-terra": "gpt-6-1-terra",
  "gpt-6-terra": "gpt-6-1-terra",
  sol: "gpt-6-sol",
  "gpt-6.1-sol": "gpt-6-sol",
};
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/** "openai/gpt-6.1-terra", "GPT-6 Terra", "luna" -> upstream model key. */
export function resolveGptMeModel(model) {
  if (typeof model !== "string" || !model.trim()) return DEFAULT_MODEL;
  const s = model.trim().toLowerCase()
    .replace(/^[a-z0-9_-]+\//, "") // provider prefix (gm/, openai/ …)
    .replace(/[\s_]+/g, "-");
  if (KNOWN_MODELS.has(s)) return s;
  return MODEL_ALIASES[s] || DEFAULT_MODEL;
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (p && typeof p === "object" && typeof p.text === "string" ? p.text : ""))
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function hasImages(messages) {
  return messages.some((m) => m && Array.isArray(m.content)
    && m.content.some((p) => p && p.type === "image_url"));
}

function toParts(content) {
  if (typeof content === "string") return content.trim() ? [{ type: "text", text: content }] : [];
  return Array.isArray(content) ? content : [];
}

// Collapse consecutive same-role turns (the web backend wants a clean
// alternation) while keeping image parts: two text turns join with a blank
// line, anything image-bearing becomes a parts array.
function mergeTurns(turns) {
  const out = [];
  for (const t of turns) {
    if (!t) continue;
    const content = typeof t.content === "string" || Array.isArray(t.content) ? t.content : "";
    const empty = typeof content === "string" ? !content.trim() : !content.length;
    if (empty) continue;
    const prev = out[out.length - 1];
    if (prev && prev.role === t.role) {
      if (typeof prev.content === "string" && typeof content === "string") {
        prev.content += "\n\n" + content;
      } else {
        prev.content = [...toParts(prev.content), ...toParts(content)];
      }
    } else {
      out.push({ role: t.role, content });
    }
  }
  while (out.length && out[0].role !== "user") out.shift();
  return out;
}

/**
 * OpenAI chat body -> gpt.me body.
 *
 * `role` carries system text plus the tool protocol (the server prepends its
 * own product prompt above it). `messages` is a single chronological pass over
 * the history: assistant `tool_calls` and `role:"tool"` results become readable
 * transcript lines IN PLACE - appending them at the end would reorder a
 * multi-round agent loop and put tool results after the later user question.
 */
export function buildGptMePayload(model, body) {
  const bodyObj = body && typeof body === "object" ? body : {};
  const messages = Array.isArray(bodyObj.messages) ? bodyObj.messages : [];
  const toolMode = hasTools(bodyObj);

  const systemText = messages
    .filter((m) => m && (m.role === "system" || m.role === "developer"))
    .map((m) => textOf(m.content))
    .filter((t) => t.trim())
    .join("\n\n");

  let role = systemText.trim();
  if (toolMode) {
    role = [role, buildToolInstructions(bodyObj, "fenced")].filter(Boolean).join("\n\n");
  }

  const turns = [];
  for (const m of messages) {
    if (!m || typeof m !== "object") continue;
    if (m.role === "user") {
      const parts = imageParts(m);
      turns.push({ role: "user", content: parts.length ? withText(parts, textOf(m.content)) : textOf(m.content) });
    } else if (m.role === "assistant") {
      const text = textOf(m.content);
      const calls = Array.isArray(m.tool_calls) ? m.tool_calls : [];
      if (calls.length) {
        const lines = calls.map((c) => {
          const fn = (c && c.function) || {};
          let args = fn.arguments;
          if (args && typeof args === "object") args = JSON.stringify(args);
          if (typeof args !== "string" || !args.trim()) args = "{}";
          return `[tool call ${(c && c.id) || ""}] ${fn.name || "?"}(${args})`;
        });
        turns.push({ role: "assistant", content: [text, ...lines].filter((t) => t && t.trim()).join("\n") });
      } else if (text.trim()) {
        turns.push({ role: "assistant", content: text });
      }
    } else if (m.role === "tool" || m.role === "function") {
      const head = "Tool result"
        + (m.name ? ` of ${m.name}` : "")
        + (m.tool_call_id ? ` (call ${m.tool_call_id})` : "");
      turns.push({ role: "user", content: `${head}:\n${textOf(m.content)}` });
    }
  }

  let outMessages = mergeTurns(turns);

  if (toolMode) {
    // Anchor the protocol at the tail of the last user turn, where the web
    // backend pays most attention (same placement the shared bridge uses).
    const { mode, forced } = selectableTools(bodyObj);
    const reminder = buildToolReminder("fenced", { mode, forced });
    const last = outMessages[outMessages.length - 1];
    if (reminder && last && last.role === "user") {
      if (typeof last.content === "string") last.content += "\n\n" + reminder;
      else last.content = [...last.content, { type: "text", text: reminder }];
    } else if (reminder) {
      outMessages.push({ role: "user", content: reminder });
    }
  }

  if (!outMessages.length) outMessages = [{ role: "user", content: "hi" }];

  return { model, role, messages: outMessages, toolMode };
}

function imageParts(m) {
  if (!m || !Array.isArray(m.content)) return [];
  return m.content
    .filter((p) => p && typeof p === "object" && p.type === "image_url")
    .map((p) => ({ type: "image_url", image_url: p.image_url }));
}

function withText(parts, text) {
  return text && text.trim() ? [...parts, { type: "text", text }] : parts;
}

function errorResponse(status, message, code) {
  return new Response(JSON.stringify({
    error: {
      message,
      type: "gptme_error",
      code: code ?? `gptme_${status}`,
    },
  }), { status, headers: { "Content-Type": "application/json" } });
}

function usageOf(body, outputText, reasoning) {
  const promptTokens = estimateInputTokens(body);
  const completionTokens = estimateOutputTokens((outputText || "").length + (reasoning || "").length);
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
    estimated: true,
  };
}

/** Read the whole upstream SSE body, returning the assistant text. */
async function collectText(stream) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop() || "";
    for (const line of lines) {
      const t = line.trim();
      if (!t.startsWith("data:")) continue;
      const d = t.slice(5).trim();
      if (!d || d === "[DONE]") continue;
      let j;
      try { j = JSON.parse(d); } catch { continue; }
      if (j?.error) {
        const e = j.error;
        const code = (e && typeof e === "object" && e.code) || "";
        const msg = (e && typeof e === "object" && e.message) || String(e);
        const err = new Error(`gpt.me stream error${code ? ` (${code})` : ""}: ${msg}`);
        err.upstreamCode = code;
        throw err;
      }
      const ch = j?.choices?.[0];
      const delta = ch?.delta?.content;
      if (typeof delta === "string" && delta) out += delta;
    }
  }
  return out;
}

/**
 * Upstream is already OpenAI-shaped SSE, but every frame must be filtered:
 * the first line is `{"credits":N,...}` (no choices), the model name is the
 * upstream slug, and `: maxai-charged-*` comments carry billing noise.
 */
export function transformGptMeSSE(stream, clientModel) {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buf = "";
  let doneEmitted = false; // a client that never sees [DONE] waits forever
  const emit = (controller, text) => controller.enqueue(encoder.encode(text));
  return stream.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      buf += decoder.decode(chunk, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() || "";
      for (const line of lines) {
        const t = line.trim();
        if (!t.startsWith("data:")) continue;
        const d = t.slice(5).trim();
        if (!d) continue;
        if (d === "[DONE]") {
          if (!doneEmitted) {
            doneEmitted = true;
            emit(controller, "data: [DONE]\n\n");
          }
          continue;
        }
        let j;
        try { j = JSON.parse(d); } catch { continue; }
        if (!j || !Array.isArray(j.choices) || j.choices.length === 0) continue;
        j.model = clientModel;
        delete j.provider;
        emit(controller, `data: ${JSON.stringify(j)}\n\n`);
      }
    },
    flush(controller) {
      const rest = buf.trim();
      if (!doneEmitted) {
        // upstream ended without a terminator (or closed mid-frame): close the
        // stream properly so the client does not hang
        if (rest === "data: [DONE]") doneEmitted = true;
        emit(controller, "data: [DONE]\n\n");
      }
    },
  }));
}

export class GptMeExecutor extends BaseExecutor {
  constructor() {
    super("gptme", {
      baseUrl: GPTME_URL,
      noAuth: true,
      authType: "none",
      headers: {
        Origin: "https://gpt.me",
        Referer: "https://gpt.me/chat",
        "User-Agent": BROWSER_UA,
      },
    });
  }

  buildUrl() {
    return GPTME_URL;
  }

  buildHeaders() {
    return {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      Origin: "https://gpt.me",
      Referer: "https://gpt.me/chat",
      "User-Agent": BROWSER_UA,
    };
  }

  transformRequest(model, body) {
    const { model: key, role, messages } = buildGptMePayload(resolveGptMeModel(model), body);
    return { model: key, role, messages };
  }

  async post(credentials, payload, signal, proxyOptions, suffix = "") {
    return proxyAwareFetch(GPTME_URL + suffix, {
      method: "POST",
      headers: this.buildHeaders(),
      body: JSON.stringify(payload),
      signal: signal ?? undefined,
    }, proxyOptions);
  }

  /** ?unlock=1 grants +5 for the current IP. Returns true when it did. */
  async unlock(signal, proxyOptions) {
    try {
      const r = await proxyAwareFetch(GPTME_URL + "?unlock=1", {
        method: "POST",
        headers: this.buildHeaders(),
        body: "{}",
        signal: signal ?? undefined,
      }, proxyOptions);
      if (!r.ok) return false;
      const j = await r.json().catch(() => null);
      return Number(j?.credits) > 0;
    } catch {
      return false;
    }
  }

  /**
   * A frame-level upstream error (limit / rate / anything else) surfaced while
   * reading the SSE body - map it the same way as an HTTP-level answer.
   */
  frameFailure(err, identity) {
    const code = err?.upstreamCode || "";
    const message = err instanceof Error ? err.message : String(err);
    if (code === "limit" || code === "budget") {
      return {
        response: errorResponse(429,
          "Every gpt.me egress IP has used today's allowance (5/IP + 5 bonus). Rotate the proxy pool or wait for the UTC reset.",
          "limit"),
        ...identity,
      };
    }
    if (code === "rate") {
      return {
        response: errorResponse(429,
          "gpt.me per-minute rate limit hit. Retry in a few seconds or add more egress IPs to the proxy pool.",
          "rate"),
        ...identity,
      };
    }
    return { response: errorResponse(502, message, "stream_error"), ...identity };
  }

  async execute({ model, body, stream, signal, log, proxyOptions = null }) {
    const upstreamModel = resolveGptMeModel(model);
    const clientModel = typeof model === "string" && model.trim() ? model.trim() : upstreamModel;

    if (upstreamModel === LOCKED_MODEL) {
      return {
        response: errorResponse(403,
          "GPT-6 Sol is app-only upstream (model_locked). Use gpt-6-1-terra on gpt.me.",
          "model_locked"),
        url: GPTME_URL,
        headers: {},
        transformedBody: body,
      };
    }

    const built = buildGptMePayload(upstreamModel, body);
    // toolMode is router-internal; the wire body is exactly {model, role, messages}
    const payload = { model: built.model, role: built.role, messages: built.messages };
    const wantedTools = built.toolMode;
    const identity = { url: GPTME_URL, headers: this.buildHeaders(), transformedBody: payload };

    let upstream;
    let rateLimited = false;
    let limitHit = false;
    try {
      upstream = await this.post(null, payload, signal, proxyOptions);
      if (upstream.status === 429) {
        const j = await upstream.json().catch(() => null);
        const code = j?.error?.code || "";
        if (code === "rate") rateLimited = true;
        else if (code === "limit") {
          if (await this.unlock(signal, proxyOptions)) {
            log?.info?.("GPTME", "daily allowance exhausted - bonus unlocked, retrying once");
            upstream = await this.post(null, payload, signal, proxyOptions);
          } else {
            limitHit = true;
          }
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log?.error?.("GPTME", `fetch failed: ${msg}`);
      if (err instanceof Error && err.name === "AbortError") {
        return { response: errorResponse(499, "Request cancelled", "aborted"), ...identity };
      }
      return { response: errorResponse(502, `gpt.me fetch failed: ${msg}`, "network"), ...identity };
    }

    if (rateLimited && upstream.status === 429) {
      return {
        response: errorResponse(429,
          "gpt.me per-minute rate limit hit. Retry in a few seconds or add more egress IPs to the proxy pool.",
          "rate"),
        ...identity,
      };
    }

    if (limitHit) {
      return {
        response: errorResponse(429,
          "Every gpt.me egress IP has used today's allowance (5/IP + 5 bonus). Rotate the proxy pool or wait for the UTC reset.",
          "limit"),
        ...identity,
      };
    }

    if (!upstream.ok) {
      const errText = await upstream.text().catch(() => "");
      let code = "";
      try { code = JSON.parse(errText)?.error?.code || ""; } catch { /* not json */ }
      if (code === "model_locked") {
        return { response: errorResponse(403, "GPT-6 Sol is app-only upstream (model_locked).", "model_locked"), ...identity };
      }
      if (code === "limit") {
        return {
          response: errorResponse(429,
            "Every gpt.me egress IP has used today's allowance (5/IP + 5 bonus). Rotate the proxy pool or wait for the UTC reset.",
            "limit"),
          ...identity,
        };
      }
      log?.error?.("GPTME", `upstream HTTP ${upstream.status}: ${errText.slice(0, 200)}`);
      return {
        response: errorResponse(upstream.status >= 500 ? 502 : upstream.status,
          `gpt.me error: ${errText.slice(0, 300) || `HTTP ${upstream.status}`}`),
        ...identity,
      };
    }

    if (wantedTools) {
      // A web backend only speaks text: buffer the turn, then translate the
      // fenced tool block (if any) into native tool_calls. Never half-emit a
      // call, since the text before it is not the answer.
      let rawText;
      try {
        rawText = await collectText(upstream.body);
      } catch (err) {
        log?.error?.("GPTME", `stream read failed: ${err instanceof Error ? err.message : err}`);
        return this.frameFailure(err, identity);
      }
      const parsed = parseToolCallReply(rawText);
      const calls = parsed.calls || [];
      const text = parsed.content || "";

      if (stream) {
        const encoder = new TextEncoder();
        const id = `chatcmpl-gm-${Date.now()}`;
        const created = Math.floor(Date.now() / 1000);
        const readable = new ReadableStream({
          start(controller) {
            const push = (delta, finishReason, usage) => controller.enqueue(encoder.encode(
              `data: ${JSON.stringify({
                id,
                object: "chat.completion.chunk",
                created,
                model: clientModel,
                choices: [{ index: 0, delta, ...(finishReason ? { finish_reason: finishReason } : {}) }],
                ...(usage ? { usage } : {}),
              })}\n\n`));
            let sent = false;
            push({ role: "assistant", content: "" }, null);
            if (text) push({ content: text }, null);
            if (calls.length) {
              sent = emitToolCallChunks(
                (delta, finishReason) => push(delta, finishReason),
                () => push({ role: "assistant", content: "" }, null),
                calls,
              );
            }
            if (!sent) push({}, "stop", usageOf(body, text, ""));
            else push({}, null, usageOf(body, text, ""));
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          },
        });
        return {
          response: new Response(readable, {
            status: 200,
            headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
          }),
          ...identity,
          responseFormat: FORMATS.OPENAI,
        };
      }

      if (!calls.length && !text.trim()) {
        log?.error?.("GPTME", "upstream returned an empty answer");
        return {
          response: errorResponse(502,
            "gpt.me returned an empty answer. Retry, or rotate to another egress IP if this keeps happening.",
            "empty_answer"),
          ...identity,
        };
      }

      const message = { role: "assistant", content: calls.length ? (text || null) : text };
      if (calls.length) {
        message.tool_calls = calls.map((call, index) => ({
          id: call.id || `call_gm_${Date.now()}_${index}`,
          type: "function",
          function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
        }));
      }
      return {
        response: new Response(JSON.stringify({
          id: `chatcmpl-gm-${Date.now()}`,
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: clientModel,
          choices: [{
            index: 0,
            message,
            finish_reason: calls.length ? "tool_calls" : "stop",
          }],
          usage: usageOf(body, text, ""),
        }), { status: 200, headers: { "Content-Type": "application/json" } }),
        ...identity,
        responseFormat: FORMATS.OPENAI,
      };
    }

    if (stream) {
      return {
        response: new Response(transformGptMeSSE(upstream.body, clientModel), {
          status: 200,
          headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
        }),
        ...identity,
        responseFormat: FORMATS.OPENAI,
      };
    }

    let text;
    try {
      text = await collectText(upstream.body);
    } catch (err) {
      log?.error?.("GPTME", `stream read failed: ${err instanceof Error ? err.message : err}`);
      return this.frameFailure(err, identity);
    }
    if (!text.trim()) {
      log?.error?.("GPTME", "upstream returned an empty answer");
      return {
        response: errorResponse(502,
          "gpt.me returned an empty answer. Retry, or rotate to another egress IP if this keeps happening.",
          "empty_answer"),
        ...identity,
      };
    }
    return {
      response: new Response(JSON.stringify({
        id: `chatcmpl-gm-${Date.now()}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: clientModel,
        choices: [{
          index: 0,
          message: { role: "assistant", content: text },
          finish_reason: "stop",
        }],
        usage: usageOf(body, text, ""),
      }), { status: 200, headers: { "Content-Type": "application/json" } }),
      ...identity,
      responseFormat: FORMATS.OPENAI,
    };
  }
}

export default GptMeExecutor;
