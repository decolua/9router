// Full-fidelity request debugger.
//
// Every chat/completions request routed through 9router is captured here:
// inbound headers (secrets redacted), the complete parsed body (messages,
// system prompt, tools, sampling params) and the upstream response text.
// Entries are kept in memory (ring buffer) and appended to an NDJSON file so
// they survive a restart.
import fs from "fs";
import path from "path";

const MAX_ENTRIES = 60;
const MAX_TEXT = 400_000;
const FILE = path.join(process.cwd(), "data", "request-debug.ndjson");

if (!global._requestDebugState) {
  global._requestDebugState = { entries: [], loaded: false };
}
const state = global._requestDebugState;

function ensureLoaded() {
  if (state.loaded) return;
  state.loaded = true;
  try {
    const raw = fs.readFileSync(FILE, "utf8");
    const lines = raw.split("\n").filter(Boolean).slice(-MAX_ENTRIES);
    state.entries = lines.map((l) => {
      try { return JSON.parse(l); } catch { return null; }
    }).filter(Boolean);
  } catch { /* first run */ }
}

function persist(entry) {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.appendFileSync(FILE, JSON.stringify(entry) + "\n");
    // compact when the file grows past the ring size
    const size = fs.statSync(FILE).size;
    if (size > 4 * 1024 * 1024) {
      const keep = state.entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
      fs.writeFileSync(FILE, keep);
    }
  } catch { /* debug capture must never break routing */ }
}

const REDACT = new Set(["authorization", "x-api-key", "api-key", "cookie", "set-cookie"]);

export function redactHeaders(headers) {
  const out = {};
  try {
    headers.forEach((v, k) => { out[k] = REDACT.has(k.toLowerCase()) ? "***redacted***" : v; });
  } catch { /* ignore */ }
  return out;
}

export function recordRequest({
  provider, model, path: reqPath, method, stream, status, durationMs,
  headers, body, responseText, error,
}) {
  ensureLoaded();
  const entry = {
    id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
    at: new Date().toISOString(),
    provider: provider || null,
    model: model || null,
    path: reqPath || null,
    method: method || "POST",
    stream: !!stream,
    status: status ?? null,
    durationMs: Math.round(durationMs || 0),
    headers: headers || {},
    body: body ?? null,
    responseText: typeof responseText === "string" ? responseText.slice(0, MAX_TEXT) : null,
    error: error || null,
  };
  state.entries.push(entry);
  if (state.entries.length > MAX_ENTRIES) state.entries.shift();
  persist(entry);
  return entry.id;
}

export function listRequests() {
  ensureLoaded();
  return state.entries.slice().reverse().map((e) => ({
    id: e.id, at: e.at, provider: e.provider, model: e.model,
    path: e.path, stream: e.stream, status: e.status,
    durationMs: e.durationMs, error: e.error,
    systemPromptChars: extractSystemPrompt(e.body)?.length || 0,
    messageCount: Array.isArray(e.body?.messages) ? e.body.messages.length : 0,
  }));
}

export function getRequest(id) {
  ensureLoaded();
  return state.entries.find((e) => e.id === id) || null;
}

export function clearRequests() {
  ensureLoaded();
  state.entries = [];
  try { fs.rmSync(FILE, { force: true }); } catch { /* ignore */ }
}

export function extractSystemPrompt(body) {
  if (!body) return "";
  if (typeof body.system === "string") return body.system;
  if (Array.isArray(body.system)) {
    return body.system.map((p) => (typeof p === "string" ? p : p?.text || "")).join("\n");
  }
  const msgs = Array.isArray(body.messages) ? body.messages : [];
  return msgs.filter((m) => m.role === "system")
    .map((m) => (typeof m.content === "string" ? m.content
      : Array.isArray(m.content) ? m.content.map((c) => c?.text || "").join("\n") : ""))
    .join("\n");
}
