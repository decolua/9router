import { BaseExecutor } from "./base.js";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyOpenAIToolBridge } from "../translator/concerns/toolBridge.js";
import { createWreqSessionPool, getWreqModule } from "../services/wreqSessionPool.js";

const VENICE_OUTERFACE_URL = "https://outerface.venice.ai";
const INFERENCE_URL = `${VENICE_OUTERFACE_URL}/api/inference/chat`;
const MINT_URL = `${VENICE_OUTERFACE_URL}/api/app/user/client_attestation/mint`;
const MIDDLEFACE_VERSION = "0.1.1272";
const DEFAULT_MODEL = "deepseek-v4-1-flash-uncensored";
const TOKEN_EXPIRATION_GRACE_MS = 60_000;
const MAX_TLS_SESSIONS = 16;
const SESSION_IDLE_TTL_MS = 5 * 60 * 1000;
const SESSION_SWEEP_INTERVAL_MS = 60 * 1000;

const venicePool = createWreqSessionPool({
  namespace: "venice",
  maxSessions: MAX_TLS_SESSIONS,
  idleTtlMs: SESSION_IDLE_TTL_MS,
  sweepIntervalMs: SESSION_SWEEP_INTERVAL_MS,
  buildSessionOptions: (proxyUrl) => ({
    profile: "chrome_133",
    proxy: proxyUrl || undefined,
    timeout: Number(process.env.VENICE_PROXY_TIMEOUT || 45000),
  }),
});

export function sweepIdleVeniceTlsSessions(now = Date.now(), idleTtlMs = SESSION_IDLE_TTL_MS) {
  return venicePool.sweepIdle(now, idleTtlMs);
}

export const __test__ = {
  MAX_TLS_SESSIONS,
  SESSION_IDLE_TTL_MS,
  getSessionCacheSize: () => venicePool.sessionCache.size,
  sweepIdleVeniceTlsSessions,
  clearAllSessions: () => venicePool.resetAll(),
};

function errorResponse(status, message) {
  return new Response(
    JSON.stringify({
      error: {
        message,
        type: "venice_error",
        code: status,
      },
    }),
    {
      status,
      headers: { "Content-Type": "application/json" },
    }
  );
}

export class VeniceExecutor extends BaseExecutor {
  constructor() {
    super("venice");
    this.noAuth = true;
    this.tokenCache = new Map(); // proxyKey -> { queue: string[], expiresAt: number }
    this.sessionPool = venicePool.sessionCache; // shared bounded wreq-js pool
    this.inFlightMints = new Map(); // proxyKey -> Promise<string>
    this.health = new Map(); // proxy -> { ok, fail, lastOk, lastFail }
    // Same data-dir convention as the other executors (adcode.js), so the health
    // history does not depend on where the checkout lives.
    this.dataDir = process.env.DATA_DIR || path.join(os.homedir(), ".xrouter");
    this.healthFile = process.env.VENICE_HEALTH_FILE || path.join(this.dataDir, "venice-health.json");
    this.localProxies = this.loadLocalProxies();
    this.loadHealth();
  }

  loadLocalProxies() {
    // VENICE_PROXY_FILE wins; otherwise look where an install actually keeps its
    // data (<DATA_DIR>/venice-proxies.txt, the same convention as the other
    // executors) and then at the checkout root. The old default was an author-local
    // Windows path, so on every other machine the pool silently came up empty and
    // requests went out direct; it is still tried last for those installs.
    const dataDir = process.env.DATA_DIR || path.join(os.homedir(), ".xrouter");
    const candidates = [
      process.env.VENICE_PROXY_FILE,
      path.join(dataDir, "venice-proxies.txt"),
      path.join(process.cwd(), "venice-proxies.txt"),
      "d:/app/file txt/proxyscrape_premium_http_proxies (5).txt",
    ].filter(Boolean);

    const seen = new Set();
    for (const candidate of candidates) {
      let raw;
      try {
        if (!fs.existsSync(candidate)) continue;
        raw = fs.readFileSync(candidate, "utf8");
      } catch {
        continue; // unreadable candidate: try the next one
      }
      const proxies = [];
      for (const line of raw.split(/\r?\n/)) {
        const value = line.trim();
        if (!value || seen.has(value)) continue;
        seen.add(value);
        proxies.push(value);
      }
      if (proxies.length) return proxies;
    }
    return [];
  }

  resolveProxy(proxyOptions) {
    if (proxyOptions?.connectionProxyUrl && proxyOptions.connectionProxyEnabled !== false) {
      return proxyOptions.connectionProxyUrl;
    }
    if (this.localProxies.length > 0) {
      const maxFail = Number(process.env.VENICE_PROXY_MAX_FAIL || 3);
      const rank = (p) => {
        const h = this.health.get(p.replace(/^https?:\/\//, ""));
        if (!h) return 0;
        return (h.lastOk || 0) - (h.fail || 0) * 60_000;
      };
      let healthy = this.localProxies.filter((p) => (this.health.get(p.replace(/^https?:\/\//, ""))?.fail || 0) < maxFail);
      if (healthy.length === 0) {
        // every lane is burned: cool the whole table down and start over
        this.health.clear();
        healthy = this.localProxies;
      }
      healthy.sort((a, b) => rank(b) - rank(a));
      const top = healthy.slice(0, Math.min(25, healthy.length));
      const p = top[Math.floor(Math.random() * top.length)];
      return p.startsWith("http://") || p.startsWith("https://") ? p : `http://${p}`;
    }
    return null;
  }

  loadHealth() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.healthFile, "utf8"));
      for (const [k, v] of Object.entries(raw)) this.health.set(k, v);
    } catch {
      // no health history yet
    }
  }

  saveHealth() {
    try {
      // Drop entries for proxies that are no longer in the pool so the file does
      // not grow with history from an old list; keep everything when the pool is
      // empty (a per-connection proxy can still be recorded).
      const known = new Set(this.localProxies.map((p) => p.replace(/^https?:\/\//, "")));
      const obj = {};
      for (const [k, v] of this.health.entries()) {
        if (known.size === 0 || known.has(k)) obj[k] = v;
      }
      fs.writeFileSync(this.healthFile, JSON.stringify(obj), { mode: 0o600 });
    } catch {
      // best-effort persistence
    }
  }

  recordProxy(proxyUrl, ok) {
    if (!proxyUrl) return;
    const key = proxyUrl.replace(/^https?:\/\//, "");
    const rec = this.health.get(key) || { ok: 0, fail: 0, lastOk: 0, lastFail: 0 };
    if (ok) {
      rec.ok++;
      rec.fail = 0;
      rec.lastOk = Date.now();
    } else {
      rec.fail++;
      rec.lastFail = Date.now();
    }
    this.health.set(key, rec);
    this.healthWrites = (this.healthWrites || 0) + 1;
    if (this.healthWrites % 15 === 0) this.saveHealth();
  }

  isTokenFresh(expiresAt) {
    if (!expiresAt || typeof expiresAt !== "number") return false;
    return (expiresAt * 1000 - TOKEN_EXPIRATION_GRACE_MS) > Date.now();
  }

  async acquireSessionLease(proxyKey, proxyUrl) {
    return venicePool.acquire(proxyKey || "direct", proxyUrl || "");
  }

  releaseSessionLease(entry) {
    venicePool.release(entry);
  }

  async getOrCreateSession(proxyKey, proxyUrl) {
    try {
      const lease = await this.acquireSessionLease(proxyKey, proxyUrl);
      this.releaseSessionLease(lease.entry);
      return lease.session;
    } catch {
      return null;
    }
  }

  evictSession(proxyKey, targetEntry = undefined) {
    venicePool.retire(proxyKey, targetEntry);
    this.tokenCache.delete(proxyKey);
  }

  async getAttestationToken(arg1, arg2) {
    let session = null;
    let proxyKey = "direct";
    let proxyUrl = null;

    if (typeof arg1 === "string") {
      proxyKey = arg1;
      proxyUrl = arg2 || null;
    } else {
      session = arg1;
      proxyKey = arg2 || "direct";
      proxyUrl = proxyKey === "direct" ? null : proxyKey;
    }

    // 1. Check existing token queue with TTL grace period
    const cached = this.tokenCache.get(proxyKey);
    if (cached && Array.isArray(cached.queue) && cached.queue.length > 0) {
      if (this.isTokenFresh(cached.expiresAt)) {
        return cached.queue.shift();
      }
      this.tokenCache.delete(proxyKey);
    }

    // 2. Deduplicate concurrent in-flight mints
    let inFlight = this.inFlightMints.get(proxyKey);
    if (inFlight) {
      await inFlight;
      const refreshed = this.tokenCache.get(proxyKey);
      if (refreshed && Array.isArray(refreshed.queue) && refreshed.queue.length > 0) {
        return refreshed.queue.shift();
      }
    }

    // 3. Initiate single in-flight batch mint
    const mintPromise = this.mintAndQueue(proxyKey, proxyUrl, session).finally(() => {
      if (this.inFlightMints.get(proxyKey) === mintPromise) {
        this.inFlightMints.delete(proxyKey);
      }
    });

    this.inFlightMints.set(proxyKey, mintPromise);
    return mintPromise;
  }

  async mintAndQueue(proxyKey, proxyUrl, existingSession = null) {
    let ownedLease = null;
    let activeSession = existingSession;
    if (!activeSession) {
      ownedLease = await this.acquireSessionLease(proxyKey, proxyUrl);
      activeSession = ownedLease.session;
    }

    const releaseOwnedLease = () => {
      if (ownedLease?.entry) {
        this.releaseSessionLease(ownedLease.entry);
        ownedLease = null;
      }
    };

    try {
      const headers = {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: "https://venice.ai",
        Referer: "https://venice.ai/chat/v2",
        "User-Agent": `venice-middleface/${MIDDLEFACE_VERSION}`,
        "x-venice-middleface-version": MIDDLEFACE_VERSION,
        "x-venice-request-timestamp-ms": String(Date.now()),
        "Sec-CH-UA": '"Not(A:Brand";v="99", "Google Chrome";v="133", "Chromium";v="133"',
        "Sec-CH-UA-Mobile": "?0",
        "Sec-CH-UA-Platform": '"Windows"',
        "Sec-Fetch-Dest": "empty",
        "Sec-Fetch-Mode": "cors",
        "Sec-Fetch-Site": "same-site",
      };

      const body = JSON.stringify({
        count: 5,
        env: {
          nativeIntegrityOk: true,
          webdriver: false,
          unexpectedGlobalsCount: 0,
        },
      });

      const doMint = async (sess) => {
        return await sess.fetch(MINT_URL, {
          method: "POST",
          headers,
          body,
        });
      };

      let mintRes;
      try {
        mintRes = await doMint(activeSession);
      } catch (err) {
        this.evictSession(proxyKey, ownedLease?.entry);
        releaseOwnedLease();
        ownedLease = await this.acquireSessionLease(proxyKey, proxyUrl);
        activeSession = ownedLease.session;
        mintRes = await doMint(activeSession);
      }

      // Transient retry with 400ms delay for 429 or 5xx (official client behavior)
      if (mintRes && [429, 500, 502, 503, 504].includes(mintRes.status)) {
        const is429 = mintRes.status === 429;
        await mintRes.body?.cancel?.().catch(() => {});
        if (is429) {
          this.evictSession(proxyKey, ownedLease?.entry);
          releaseOwnedLease();
          ownedLease = await this.acquireSessionLease(proxyKey, proxyUrl);
          activeSession = ownedLease.session;
        }
        await new Promise((r) => setTimeout(r, 400));
        mintRes = await doMint(activeSession);
      }

      if (!mintRes || mintRes.status !== 200) {
        const status = mintRes ? mintRes.status : 502;
        const errText = mintRes ? await mintRes.text().catch(() => "") : "No response";
        throw new Error(`Attestation mint failed with HTTP ${status}: ${errText}`);
      }

      const data = await mintRes.json();
      const tokens = data.tokens
        ? data.tokens.map((t) => (typeof t === "string" ? t : t.token))
        : data.token
        ? [data.token]
        : [];

      if (!tokens.length) {
        throw new Error("No tokens returned from Venice attestation mint");
      }

      const expiresAt = typeof data.expiresAt === "number" ? data.expiresAt : Math.floor(Date.now() / 1000) + 300;
      const firstToken = tokens.shift();

      this.tokenCache.set(proxyKey, {
        queue: tokens,
        expiresAt,
      });

      return firstToken;
    } finally {
      releaseOwnedLease();
    }
  }

  formatPayload(model, bodyObj) {
    const rawModel = String(model || "").replace(/^(venice\/|venice-ai\/|veniceai\/)/, "") || DEFAULT_MODEL;
    const messages = Array.isArray(bodyObj.messages) ? bodyObj.messages : [];

    let systemPrompt = "";
    const prompt = [];

    const tools = Array.isArray(bodyObj.tools) && bodyObj.tools.length > 0
      ? bodyObj.tools
      : (Array.isArray(bodyObj._openaiToolBridge?.tools) ? bodyObj._openaiToolBridge.tools : []);

    if (tools.length > 0) {
      const toolDefs = tools.map((t) => {
        const fn = t.function || t;
        const desc = fn.description ? `: ${fn.description}` : "";
        const params = fn.parameters ? `\n  parameters: ${JSON.stringify(fn.parameters)}` : "";
        return `- ${fn.name}${desc}${params}`;
      }).join("\n");

      const toolInstruction = `[Tools Available]\nYou have access to the following tools:\n${toolDefs}\n\nTo invoke a tool, output a JSON tool_call block:\n<tool_call>{"name": "tool_name", "arguments": { ... }}</tool_call>\nOnly call a tool when necessary to fulfill the request.`;
      systemPrompt = toolInstruction;
    }

    for (const msg of messages) {
      if (msg.role === "system") {
        systemPrompt += (systemPrompt ? "\n\n" : "") + (typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content));
      } else if (msg.role === "tool") {
        const toolName = msg.name ? ` (${msg.name})` : "";
        const content = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
        prompt.push({
          role: "user",
          content: `[Tool Result${toolName}]:\n${content}`,
        });
      } else if (msg.role === "assistant" && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        let content = typeof msg.content === "string" && msg.content ? msg.content + "\n" : "";
        for (const tc of msg.tool_calls) {
          const name = tc.function?.name || "";
          const args = tc.function?.arguments || "{}";
          content += `<tool_call>{"name":"${name}","arguments":${typeof args === "string" ? args : JSON.stringify(args)}}</tool_call>\n`;
        }
        prompt.push({
          role: "assistant",
          content: content.trim(),
        });
      } else {
        prompt.push({
          role: msg.role === "assistant" ? "assistant" : "user",
          content: typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content),
        });
      }
    }

    if (!prompt.some((m) => m.role === "user")) {
      prompt.push({ role: "user", content: "Hello" });
    }

    return {
      requestId: crypto.randomUUID(),
      modelId: rawModel,
      prompt,
      systemPrompt: systemPrompt || undefined,
      temperature: bodyObj.temperature ?? 0.7,
      topP: bodyObj.top_p ?? 0.9,
      simpleMode: false,
    };
  }

  async execute({ model, body, stream, credentials, signal, log, proxyOptions = null }) {
    try {
      await getWreqModule();
    } catch {
      return {
        response: errorResponse(500, "wreq-js is required for Venice executor TLS impersonation"),
        url: INFERENCE_URL,
        headers: {},
        transformedBody: body,
      };
    }

    const bodyObj = body || {};
    const payload = this.formatPayload(model, bodyObj);

    const commonHeaders = {
      "Content-Type": "application/json",
      Accept: "text/event-stream, application/json, */*",
      Origin: "https://venice.ai",
      Referer: "https://venice.ai/chat/v2",
      "User-Agent": `venice-middleface/${MIDDLEFACE_VERSION}`,
      "x-venice-middleface-version": MIDDLEFACE_VERSION,
      "x-venice-request-timestamp-ms": String(Date.now()),
      "Sec-CH-UA": '"Not(A:Brand";v="99", "Google Chrome";v="133", "Chromium";v="133"',
      "Sec-CH-UA-Mobile": "?0",
      "Sec-CH-UA-Platform": '"Windows"',
      "Sec-Fetch-Dest": "empty",
      "Sec-Fetch-Mode": "cors",
      "Sec-Fetch-Site": "same-site",
    };

    // Rotating pool: each attempt draws the next proxy lane and re-mints the
    // attestation token bound to that egress, so a dead lane or a 429/quota
    // burned IP costs one attempt instead of the whole request.
    // One dead lane (or a 429-burned IP) should cost one attempt, not the whole
    // request, but the ceiling has to stay bounded: each attempt can burn the
    // full VENICE_PROXY_TIMEOUT, so a large pool must not turn into a multi-minute
    // hang. Cap the rotating-pool budget at PROXY_ATTEMPT_CAP attempts.
    const PROXY_ATTEMPT_CAP = 5;
    const configuredAttempts = Math.floor(Number(process.env.VENICE_MAX_ATTEMPTS || 0));
    const maxAttempts =
      (Number.isFinite(configuredAttempts) && configuredAttempts > 0 ? configuredAttempts : 0) ||
      (this.localProxies.length > 1 && !proxyOptions?.connectionProxyUrl
        ? Math.min(this.localProxies.length, PROXY_ATTEMPT_CAP)
        : 3);

    let lease = null;
    const releaseLeaseOnce = () => {
      if (lease?.entry) {
        this.releaseSessionLease(lease.entry);
        lease = null;
      }
    };

    let upstreamRes = null;
    let attestationToken = null;
    let activeProxyKey = "direct";
    let lastErr = "no attempt made";

    for (let attempt = 1; attempt <= maxAttempts && !upstreamRes; attempt++) {
      const proxyUrl = this.resolveProxy(proxyOptions);
      const proxyKey = proxyUrl || "direct";
      activeProxyKey = proxyKey;
      try {
        lease = await this.acquireSessionLease(proxyKey, proxyUrl);
        if (!lease?.session) throw new Error("Failed to obtain session for Venice attestation mint");
        attestationToken = await this.getAttestationToken(lease.session, proxyKey);

        const res = await lease.session.fetch(INFERENCE_URL, {
          method: "POST",
          headers: { ...commonHeaders, "x-venice-client-attestation": attestationToken },
          body: JSON.stringify(payload),
          signal,
        });

        if (res.ok) {
          this.recordProxy(proxyUrl, true);
          upstreamRes = res;
          break;
        }

        const errText = await res.text().catch(() => "");
        lastErr = `Venice AI Error (${res.status}): ${errText.slice(0, 300)}`;
        this.recordProxy(proxyUrl, false);
        this.evictSession(proxyKey, lease?.entry);
        releaseLeaseOnce();
        if (res.status === 400 && /modelNotFound|invalid_model/i.test(errText)) break;
      } catch (err) {
        lastErr = `Venice transport/attestation error: ${err.message}`;
        this.recordProxy(proxyUrl, false);
        this.evictSession(proxyKey, lease?.entry);
        releaseLeaseOnce();
      }
    }

    if (!upstreamRes) {
      releaseLeaseOnce();
      return {
        response: errorResponse(502, `Venice failed after ${maxAttempts} attempts: ${lastErr}`),
        url: INFERENCE_URL,
        headers: {},
        transformedBody: payload,
      };
    }

    const headers = { ...commonHeaders, "x-venice-client-attestation": attestationToken };

    const id = `chatcmpl-vnc-${Date.now()}`;
    const created = Math.floor(Date.now() / 1000);
    const resolvedModel = payload.modelId;

    if (stream) {
      const executor = this;
      const encoder = new TextEncoder();
      const reader = upstreamRes.body.getReader();
      const decoder = new TextDecoder("utf-8");

      const readable = new ReadableStream({
        async start(controller) {
          let buffer = "";

          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;

              buffer += decoder.decode(value, { stream: true });
              const lines = buffer.split("\n");
              buffer = lines.pop() || "";

              for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed) continue;

                let contentChunk = "";
                try {
                  const parsed = JSON.parse(trimmed);
                  if (parsed.kind === "content" && parsed.content) {
                    contentChunk = parsed.content;
                  }
                } catch {
                  // Ignore metadata or parse failures
                }

                if (contentChunk) {
                  const sseChunk = {
                    id,
                    object: "chat.completion.chunk",
                    created,
                    model: resolvedModel,
                    choices: [
                      {
                        index: 0,
                        delta: { content: contentChunk },
                        finish_reason: null,
                      },
                    ],
                  };
                  controller.enqueue(encoder.encode(`data: ${JSON.stringify(sseChunk)}\n\n`));
                }
              }
            }

            // Emit final chunk
            const finalChunk = {
              id,
              object: "chat.completion.chunk",
              created,
              model: resolvedModel,
              choices: [
                {
                  index: 0,
                  delta: {},
                  finish_reason: "stop",
                },
              ],
            };
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(finalChunk)}\n\n`));
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          } catch (err) {
            executor.evictSession(activeProxyKey, lease?.entry);
            controller.error(err);
          } finally {
            try { reader.releaseLock(); } catch {}
            releaseLeaseOnce();
          }
        },
        async cancel(reason) {
          try {
            await reader.cancel(reason);
          } catch {}
          try { reader.releaseLock(); } catch {}
          releaseLeaseOnce();
        },
      });

      return {
        response: new Response(readable, {
          status: 200,
          headers: {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          },
        }),
        url: INFERENCE_URL,
        headers,
        transformedBody: payload,
      };
    }

    // Non-streaming response handling
    const rawBody = await upstreamRes.text().catch(() => "");
    releaseLeaseOnce();
    let fullText = "";
    for (const line of rawBody.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed.kind === "content" && parsed.content) {
          fullText += parsed.content;
        }
      } catch {}
    }

    const nonStreamBody = {
      id,
      object: "chat.completion",
      created,
      model: resolvedModel,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: fullText,
          },
          finish_reason: "stop",
        },
      ],
      usage: {
        prompt_tokens: 15,
        completion_tokens: Math.ceil(fullText.length / 4),
        total_tokens: 15 + Math.ceil(fullText.length / 4),
      },
    };

    const tools = Array.isArray(bodyObj?.tools) && bodyObj.tools.length > 0
      ? bodyObj.tools
      : (Array.isArray(bodyObj?._openaiToolBridge?.tools) ? bodyObj._openaiToolBridge.tools : []);

    if (tools.length > 0 && fullText) {
      const bridged = applyOpenAIToolBridge({ content: fullText }, { tools });
      if (bridged.openaiToolBridge?.applied && bridged.tool_calls?.length > 0) {
        nonStreamBody.choices[0].message.tool_calls = bridged.tool_calls;
        nonStreamBody.choices[0].message.content = bridged.content;
        nonStreamBody.choices[0].finish_reason = "tool_calls";
      }
    }

    return {
      response: new Response(JSON.stringify(nonStreamBody), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
        },
      }),
      url: INFERENCE_URL,
      headers,
      transformedBody: payload,
    };
  }
}
