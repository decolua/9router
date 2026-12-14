// FreeBuff Code HTTP executor — talks to the freebuff backend (www.codebuff.com)
// directly, no CLI binary needed. Works on any host, Railway included.
//
// Protocol (reverse-engineered 2026-12-14, see 9router-dev references/freebuff.md):
//   catalog    GET  /api/v1/freebuff/models           → { fetchId, rows[] } (device-signed)
//   run start  POST /api/v1/agent-runs                → { runId }
//   chat       POST /api/v1/chat/completions          → OpenAI-compatible SSE/JSON
//   run end    POST /api/v1/agent-runs (action FINISH)
// The free tier gates completions on the request looking exactly like the
// CLI's own: body must carry the CLI system prompt + tool set + codebuff
// metadata (this module replays a captured template), and every request is
// Ed25519 device-signed (key registered once per account via
// POST /api/v1/freebuff/device-keys). Free-model turns need no session
// admission; paid (premium) rows would need one and drain wallet hours —
// not supported here yet.
//
// Credentials come from the CLI state files (~/.config/manicode/): the OAuth
// flow in src/lib/oauth/providers/freebuffcode.js writes credentials.json,
// and device-key.json is generated + registered on first use if absent.
import { createHash, createPrivateKey, generateKeyPairSync, randomUUID, sign as nodeSign } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import zlib from "node:zlib";

// Template is read from disk (not imported) so the file works identically
// under Next's webpack build and under plain node/bun test runners.
const template = (() => {
  const candidates = [
    new URL("./freebuff-code-assets/free-turn-template.json", import.meta.url),
    join(process.cwd(), "open-sse", "executors", "freebuff-code-assets", "free-turn-template.json"),
  ];
  for (const p of candidates) {
    try { return JSON.parse(readFileSync(p, "utf8")); } catch { /* try next */ }
  }
  throw new Error("freebuff-code-assets/free-turn-template.json not found next to the executor");
})();

const BASE = process.env.FREEBUFF_API_BASE || "https://www.codebuff.com";
const CONFIG_DIR = process.env.FREEBUFF_CONFIG_DIR || join(homedir(), ".config", "manicode");
const CLIENT_VERSION = template.headers?.client_version || "0.2.39";
const UA = template.headers?.user_agent || "ai-sdk/openai-compatible/0.0.0-test/codebuff";
const OVERALL_TIMEOUT_MS = 300000;
const instanceUuid = randomUUID();
const clientId = "9router-" + randomUUID().slice(0, 8);

function cliFile(name) {
  const p = join(CONFIG_DIR, name);
  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null;
}

function loadCredentials(accessToken) {
  const stored = cliFile("credentials.json")?.default;
  const authToken = stored?.authToken || accessToken;
  if (!authToken) return null;
  return { authToken, userId: stored?.id || null, email: stored?.email || "" };
}

// --- device key (Ed25519, one per install; registered per account+host) ---

function loadOrCreateDeviceKey(token, userId) {
  const scope = `${BASE} user:${userId ?? "unknown"}`;
  let record = cliFile("device-key.json");
  let keyId = record?.registrations?.[scope];
  if (record?.privateKey && keyId) {
    return { keyId, key: createPrivateKey({ key: Buffer.from(record.privateKey, "base64url"), format: "der", type: "pkcs8" }), record, scope };
  }
  // generate a fresh pair and register it
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const rawPub = publicKey.export({ format: "der", type: "spki" }).subarray(12); // SPKI header is 12 bytes for Ed25519
  const b64url = (b) => Buffer.from(b).toString("base64url");
  const pubB64 = b64url(rawPub);
  const privB64 = b64url(privateKey.export({ format: "der", type: "pkcs8" }));
  record = { version: 1, publicKey: pubB64, privateKey: privB64, registrations: {} };

  const res = fetch(`${BASE}/api/v1/freebuff/device-keys`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ publicKey: pubB64, client: "cli" }),
  }).then((r) => r.json().catch(() => null));
  return res.then((body) => {
    const newKeyId = typeof body?.keyId === "string" ? body.keyId : null;
    if (!newKeyId) throw new Error(`freebuff device-key registration failed: ${JSON.stringify(body)?.slice(0, 200)}`);
    record.registrations[scope] = newKeyId;
    try {
      mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
      const tmp = join(CONFIG_DIR, `device-key.json.tmp-${process.pid}`);
      writeFileSync(tmp, JSON.stringify(record, null, 2), { mode: 0o600 });
      renameSync(tmp, join(CONFIG_DIR, "device-key.json"));
    } catch { /* persist is best-effort; the key stays in memory for this process */ }
    return { keyId: newKeyId, key: createPrivateKey({ key: Buffer.from(privB64, "base64url"), format: "der", type: "pkcs8" }), record, scope };
  });
}

function deviceHeaders(key, keyId, method, path, bodyBytes, fetchId) {
  const ts = Date.now();
  const payload = ["freebuff-device-v1", method.toUpperCase(), path, String(ts), createHash("sha256").update(bodyBytes ?? "").digest("hex"), fetchId ?? ""].join("\n");
  return {
    "x-freebuff-device-key": keyId,
    "x-freebuff-device-ts": String(ts),
    "x-freebuff-device-sig": nodeSign(null, Buffer.from(payload), key).toString("base64url"),
    ...(fetchId ? { "x-freebuff-catalog-fetch": fetchId } : {}),
  };
}

// --- protocol steps ---

async function getCatalog(state, signal) {
  const res = await fetch(`${BASE}/api/v1/freebuff/models`, {
    headers: {
      Authorization: `Bearer ${state.authToken}`,
      "x-freebuff-acting-user-id": state.userId ?? "",
      "x-freebuff-catalog-protocol": "1",
      "x-freebuff-client-version": CLIENT_VERSION,
      "user-agent": UA,
      ...deviceHeaders(state.key, state.keyId, "GET", "/api/v1/freebuff/models", null, null),
    },
    signal,
  });
  if (!res.ok) throw new Error(`freebuff catalog HTTP ${res.status}`);
  const cat = await res.json();
  if (!cat?.fetchId || !Array.isArray(cat?.rows)) throw new Error("freebuff catalog response malformed");
  return cat;
}

function pickRow(cat, requestedModel) {
  const free = cat.rows.filter((r) => !r.premium);
  const q = String(requestedModel || "").toLowerCase();
  const byName = free.find((r) => (r.displayName || "").toLowerCase().includes(q.replace(/[^a-z0-9.]/g, "")));
  const deepseek = free.find((r) => /deepseek/i.test(r.displayName || ""));
  return byName || deepseek || free[0] || null;
}

// Session lifecycle: free-model turns still ride a wallet-hour session.
// Admission opens it (drains hours), DELETE closes it (stops the drain).
async function admitSession(state, row, claim, fetchId, signal) {
  const path = "/api/v1/freebuff/session/admission";
  const headers = {
    Authorization: `Bearer ${state.authToken}`,
    "x-freebuff-wallet-spend-limit": "session",
    "x-freebuff-model": row.handle,
    "x-freebuff-catalog-protocol": "1",
    "x-freebuff-catalog-fetch": fetchId,
    "x-freebuff-client-version": CLIENT_VERSION,
    "x-freebuff-env": "v1;in=1;out=1;tp=none;term=0;ct=0;sz=120x30;ci=0;ssh=0;l=1;p=shell;g=other;osc=0;tzo=0;px=none;tls=1;ca=1;cde=none;ctr=none;vm=unk;wsl=0",
    "x-freebuff-multi-session": "1",
    "x-freebuff-purchase-continuity": "1",
    "x-freebuff-instance-id": claim,
    ...deviceHeaders(state.key, state.keyId, "POST", path, null, fetchId),
  };
  const res = await fetch(`${BASE}${path}`, { method: "POST", headers, signal });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    let detail = "";
    try { const j = JSON.parse(text); detail = `${j.error || ""} ${j.message || ""}`.trim(); } catch { detail = text.slice(0, 160); }
    const err = new Error(`freebuff claim admission failed (HTTP ${res.status}): ${detail}`);
    err.status = res.status;
    throw err;
  }
  return true;
}

async function startRun(state, signal) {
  const res = await fetch(`${BASE}/api/v1/agent-runs`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${state.authToken}`, "x-freebuff-acting-user-id": state.userId ?? "" },
    body: JSON.stringify({ action: "START", agentId: "base3-free-catalog", ancestorRunIds: [] }),
    signal,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.runId) throw new Error(`freebuff agent-runs START failed (HTTP ${res.status})`);
  return data.runId;
}

async function finishRun(state, runId, signal) {
  try {
    await fetch(`${BASE}/api/v1/agent-runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${state.authToken}`, "x-freebuff-acting-user-id": state.userId ?? "" },
      body: JSON.stringify({ action: "FINISH", runId, status: "completed", totalSteps: 1, directCredits: 0, totalCredits: 0, steps: [], turnKpis: { durationMs: 0, ttftMs: 0, toolCalls: 0, badToolCalls: 0 } }),
      signal,
    });
  } catch { /* best-effort */ }
}

function buildBody(row, messages, runId, stream, claim, tools, toolChoice) {
  const md = {
    freebuff_instance_id: claim,
    freebuff_multi_session: template.metadataStatics.freebuff_multi_session,
    surface: template.metadataStatics.surface,
    freebuff_client_env: template.metadataStatics.freebuff_client_env,
    freebuff_input_profile: template.metadataStatics.freebuff_input_profile,
    repo_snapshot: template.metadataStatics.repo_snapshot,
    trace_session_id: randomUUID(),
    compaction_version: template.metadataStatics.compaction_version,
    compaction_root_model: row.handle,
    compaction_root_version: template.metadataStatics.compaction_root_version,
    compaction_root_run_id: runId,
    compaction_request_id: randomUUID(),
    compaction_request_group: "other",
    llm_step_number: "1",
    run_id: runId,
    client_id: clientId,
    cost_mode: "free",
  };
  return {
    model: row.handle,
    messages: [template.systemMessage, ...messages],
    codebuff_metadata: md,
    provider: { data_collection: "deny" },
    // Caller-supplied tools replace the CLI's own set (whose handlers do not
    // exist on this host); chat-only requests keep the captured CLI tools so
    // the body stays byte-shaped like the CLI's.
    tools: tools?.length ? tools : template.tools,
    tool_choice: toolChoice ?? template.toolChoice,
    stream,
  };
}

// Map 9router chat messages onto the wire format the CLI uses
// (user content as text-part arrays, assistant as plain strings).
// Tool-calling round-trips pass through in standard OpenAI shapes:
// assistant.tool_calls and role:'tool' results ride the body verbatim.
function mapMessages(messages) {
  const out = [];
  for (const m of messages) {
    if (!m || typeof m !== "object") continue;
    if (m.role === "tool") {
      const text = typeof m.content === "string"
        ? m.content
        : Array.isArray(m.content) ? m.content.map((p) => p?.text || "").join("\n") : "";
      out.push({ role: "tool", tool_call_id: m.tool_call_id, content: text });
      continue;
    }
    if (m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      out.push({
        role: "assistant",
        content: typeof m.content === "string" ? m.content : "",
        tool_calls: m.tool_calls,
      });
      continue;
    }
    const text = typeof m.content === "string"
      ? m.content
      : Array.isArray(m.content) ? m.content.map((p) => p?.text || "").join("\n") : "";
    if (!text.trim()) continue;
    if (m.role === "user") out.push({ role: "user", content: [{ type: "text", text }] });
    else if (m.role === "assistant") out.push({ role: "assistant", content: text });
    else if (m.role === "system") out.push({ role: "user", content: [{ type: "text", text: `[System note] ${text}` }] });
  }
  return out;
}

// --- streaming helpers ---

function sseTransform(upstreamBody, model, id) {
  const decoder = new TextDecoder();
  let buffer = "";
  let started = false;
  const chunk = (delta, finish) => JSON.stringify({
    id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model,
    choices: [{ index: 0, delta, finish_reason: finish ?? null }],
  });
  return new ReadableStream({
    async start(controller) {
      const enc = new TextEncoder();
      const push = (s) => controller.enqueue(enc.encode(s));
      push(`data: ${chunk({ role: "assistant", content: "" })}\n\n`);
      try {
        for await (const value of upstreamBody) {
          buffer += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, idx).trim();
            buffer = buffer.slice(idx + 1);
            if (!line.startsWith("data:")) continue;
            const data = line.slice(5).trim();
            if (data === "[DONE]") continue;
            let parsed;
            try { parsed = JSON.parse(data); } catch { continue; }
            const choice = parsed?.choices?.[0];
            const delta = choice?.delta ?? {};
            // Forward text, tool-call fragments and the finish reason as-is so
            // the caller's agent loop can run the tools and continue.
            if (typeof delta.content === "string" && delta.content) {
              started = true;
              push(`data: ${chunk({ content: delta.content })}\n\n`);
            }
            if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) {
              started = true;
              push(`data: ${chunk({ tool_calls: delta.tool_calls })}\n\n`);
            }
            if (choice?.finish_reason) {
              push(`data: ${chunk({}, choice.finish_reason)}\n\n`);
            }
          }
        }
      } catch (err) {
        if (!started) {
          controller.enqueue(enc.encode(`data: ${JSON.stringify({ error: { message: String(err?.message || err), type: "upstream_error" } })}\n\n`));
        }
      }
      push(`data: ${chunk({}, "stop")}\n\n`);
      push("data: [DONE]\n\n");
      controller.close();
    },
  });
}

// --- executor entry ---

export async function runHttpChat({ messages, tools, toolChoice, stream, accessToken, signal, log }) {
  const creds = loadCredentials(accessToken);
  if (!creds) throw new Error("freebuff credentials not found — connect FreeBuff Code first (OAuth writes them)");
  const state = { ...creds, ...(await loadOrCreateDeviceKey(creds.authToken, creds.userId)) };
  state.userId ??= null;

  const cat = await getCatalog(state, signal);
  const row = pickRow(cat, "deepseek");
  if (!row?.handle) throw new Error("freebuff catalog has no usable free model row");

  // The free-mode gate requires a server-known instance claim (cli:<uuid>).
  // A claim is minted by a multi-session admission (costs one daily
  // freebucks slot) and then stays valid for subsequent turns at no cost.
  // It is persisted in freebuff-claim.json and reused across requests.
  const claimFile = join(CONFIG_DIR, "freebuff-claim.json");
  let claim = existsSync(claimFile) ? JSON.parse(readFileSync(claimFile, "utf8"))?.instanceId : null;
  if (!claim) {
    claim = `cli:${randomUUID()}`;
    await admitSession(state, row, claim, cat.fetchId, signal);
    try {
      mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
      writeFileSync(claimFile, JSON.stringify({ instanceId: claim }, null, 2), { mode: 0o600 });
    } catch { /* persist best-effort */ }
    log?.info?.("FREEBUFF-CODE-HTTP", `claim minted ${claim.slice(0, 14)}`);
  }

  const runId = await startRun(state, signal);
  log?.info?.("FREEBUFF-CODE-HTTP", `run ${runId.slice(0, 8)} model ${row.displayName}`);

  // Caller tools replace the CLI's set; if the fingerprint gate refuses that
  // body (403), retry once with the untouched CLI template (text-only).
  const wire = buildBody(row, mapMessages(messages), runId, stream === true, claim, tools, toolChoice);
  let plain = JSON.stringify(wire);
  let gz = zlib.gzipSync(Buffer.from(plain));
  const id = `chatcmpl-freebuff-${Date.now()}`;
  const baseHeaders = {
    accept: "*/*",
    "content-type": "application/json",
    authorization: `Bearer ${state.authToken}`,
    "user-agent": UA,
    "x-freebuff-acting-user-id": state.userId ?? "",
    "x-freebuff-catalog-fetch": cat.fetchId,
    "x-freebuff-client-version": CLIENT_VERSION,
    "x-freebuff-sse-gzip-recovery": "1",
  };
  const sendCompletions = (bodyGz) =>
    fetch(`${BASE}/api/v1/chat/completions`, {
      method: "POST",
      headers: {
        ...baseHeaders,
        "accept-encoding": "gzip, deflate, br",
        "content-encoding": "gzip",
        ...deviceHeaders(state.key, state.keyId, "POST", "/api/v1/chat/completions", bodyGz, cat.fetchId),
      },
      body: bodyGz,
      signal,
    });

  let res = await sendCompletions(gz);
  // 428 = the claim is unknown/expired server-side. Mint a fresh claim via a
  // multi-session admission (consumes one daily freebucks slot) and retry once.
  if (res.status === 428) {
    claim = `cli:${randomUUID()}`;
    await admitSession(state, row, claim, cat.fetchId, signal);
    try { writeFileSync(claimFile, JSON.stringify({ instanceId: claim }, null, 2), { mode: 0o600 }); } catch { /* best-effort */ }
    log?.info?.("FREEBUFF-CODE-HTTP", `claim re-minted ${claim.slice(0, 14)} — retrying completions`);
    wire.codebuff_metadata.freebuff_instance_id = claim;
    plain = JSON.stringify(wire);
    gz = zlib.gzipSync(Buffer.from(plain));
    res = await sendCompletions(gz);
  }
  // Gate refused the caller-tools body: fall back to the CLI's own template.
  if (res.status === 403 && tools?.length) {
    log?.info?.("FREEBUFF-CODE-HTTP", "gate refused caller tools — retrying text-only with the CLI template");
    const fallbackWire = buildBody(row, mapMessages(messages), runId, stream === true, claim);
    const fallbackGz = zlib.gzipSync(Buffer.from(JSON.stringify(fallbackWire)));
    res = await sendCompletions(fallbackGz);
  }
  log?.info?.("FREEBUFF-CODE-HTTP", `completions HTTP ${res.status}`);

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    await finishRun(state, runId, null).catch(() => {});
    let msg = `freebuff completions HTTP ${res.status}`;
    try { const j = JSON.parse(errText); msg += `: ${j.error || ""} ${j.message || ""}`.trim(); } catch { if (errText) msg += `: ${errText.slice(0, 200)}`; }
    throw new Error(msg);
  }

  if (stream === true) {
    // FINISH the run after the stream drains (claim-based turns are free; no
    // session DELETE is needed — the claim itself is the billing unit).
    const finish = () => finishRun(state, runId, null).catch(() => {});
    const transformed = sseTransform(res.body, row.displayName || "freebuff-code", id);
    return { response: new Response(transformed, { status: 200, headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } }), finish };
  }

  const text = await res.text();
  await finishRun(state, runId, null).catch(() => {});
  let content = "";
  let usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  let finishReason = "stop";
  // Assemble streamed tool_calls the standard OpenAI way: fragments arrive
  // indexed, arguments concatenated across chunks.
  const toolCallsById = new Map();
  const toolCallOrder = [];
  try {
    for (const line of text.split("\n")) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      const parsed = JSON.parse(data);
      const choice = parsed?.choices?.[0];
      const delta = choice?.delta ?? {};
      if (typeof delta?.content === "string") content += delta.content;
      for (const tc of Array.isArray(delta?.tool_calls) ? delta.tool_calls : []) {
        const slot = tc.index ?? 0;
        const key = tc.id || `${slot}`;
        if (!toolCallsById.has(key)) {
          toolCallsById.set(key, { index: slot, id: tc.id ?? undefined, type: "function", function: { name: "", arguments: "" } });
          toolCallOrder.push(key);
        }
        const entry = toolCallsById.get(key);
        if (tc.id) entry.id = tc.id;
        if (tc.function?.name) entry.function.name += tc.function.name;
        if (typeof tc.function?.arguments === "string") entry.function.arguments += tc.function.arguments;
      }
      if (choice?.finish_reason) finishReason = choice.finish_reason;
      if (parsed?.usage) usage = parsed.usage;
    }
  } catch { content = text.slice(0, 4000); }
  const toolCalls = toolCallOrder.map((k) => {
    const t = toolCallsById.get(k);
    return { id: t.id || `call_${randomUUID().slice(0, 8)}`, type: "function", function: { name: t.function.name, arguments: t.function.arguments } };
  });
  const message = { role: "assistant", content: content || (toolCalls.length ? "" : "(FreeBuff returned an empty response)") };
  if (toolCalls.length) message.tool_calls = toolCalls;
  return {
    response: new Response(JSON.stringify({
      id, object: "chat.completion", created: Math.floor(Date.now() / 1000), model: row.displayName || "freebuff-code",
      choices: [{ index: 0, message, finish_reason: toolCalls.length ? "tool_calls" : finishReason }],
      usage,
    }), { status: 200, headers: { "Content-Type": "application/json" } }),
    finish: null,
  };
}
