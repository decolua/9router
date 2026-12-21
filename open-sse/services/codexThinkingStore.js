import { createHash } from "node:crypto";
import { readThinking, writeThinking } from "../../src/lib/db/repos/thinkingRepo.js";
import { FORMATS } from "../translator/formats.js";
import { CLAUDE_BLOCK, RESPONSES_EVENT, RESPONSES_ITEM, RESPONSES_STATUS, ROLE } from "../translator/schema/index.js";
import { extractClientSessionId } from "../utils/sessionManager.js";
import { parseSSELine } from "../utils/streamHelpers.js";

const OWNER = "responses-owner";
const ANCHOR = "codex-turn";
const MAX_TURN_CHARS = 2 * 1024 * 1024;
const MAX_ITEMS = 256;
const RESPONSE_DONE = "response.done";
const MAX_NATIVE_CHARS = 32 * 1024 * 1024;
const CODEX_PREFIX = "gAAAA";
const GROK_ITEM = /^(?:tco_|rs_[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$)/i;

function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

// An explicit conversation is required for insertion; never use an account-wide session fallback.
export function reasoningScope({ provider = FORMATS.CODEX, model, connectionId, credentials, headers = credentials?.rawHeaders, body, apiKey, sourceFormat, accountChanged }) {
  const session = extractClientSessionId(headers, body, provider, true);
  const connection = connectionId || credentials?.connectionId;
  const account = credentials?.providerSpecificData;
  const workspace = account?.workspaceId || account?.chatgptAccountId || account?.accountId;
  const sessionKey = session && digest(JSON.stringify([workspace, apiKey, session,
    headers?.["x-claude-code-session-id"], headers?.["x-claude-code-agent-id"]]));
  const owner = digest(JSON.stringify([provider, connection, model, sessionKey || [workspace, apiKey, body?.prompt_cache_key]]));
  const codex = provider === FORMATS.CODEX;
  const replay = codex && connection && model && session && !body?._compact && !Array.isArray(body?.input)
    && (sourceFormat === FORMATS.CLAUDE || sourceFormat === FORMATS.OPENAI);
  return { provider, codex, owner, sessionKey, replay: Boolean(replay), accountChanged, native: Array.isArray(body?.input) };
}

// A cold native history has no provenance yet. This checks transport shape only, not authenticity.
function nativeEnvelope(value) {
  if (!value.startsWith(CODEX_PREFIX) || value.length > MAX_NATIVE_CHARS || !/^[\w-]+={0,2}$/.test(value)) return false;
  const chars = value.length - (value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0);
  if (chars % 4 === 1 || (chars !== value.length && value.length % 4 !== 0)) return false;
  const headerAndTag = 1 + 8 + 16 + 32;
  const blockBytes = 16;
  const size = Math.floor(chars * 3 / 4) - headerAndTag;
  return size > 0 && size % blockBytes === 0;
}

function canKeep(item, scope) {
  const value = item.encrypted_content;
  if (typeof value !== "string" || !value || value.length > MAX_NATIVE_CHARS) return false;
  const known = readThinking(OWNER, digest(value));
  if (known) {
    if (!scope.codex) return known.provider !== FORMATS.CODEX;
    return !scope.accountChanged && !known.rejected && known.owner === scope.owner;
  }
  if (!scope.codex) return !value.startsWith(CODEX_PREFIX);
  return scope.native && !scope.accountChanged && !GROK_ITEM.test(item.id) && nativeEnvelope(value);
}

function codexValue(value) {
  if (typeof value !== "string" || !value) return false;
  if (value.startsWith(CODEX_PREFIX)) return true;
  const known = readThinking(OWNER, digest(value));
  return known?.provider === FORMATS.CODEX;
}

const THOUGHT_TYPES = new Set([CLAUDE_BLOCK.THINKING, CLAUDE_BLOCK.REDACTED_THINKING, RESPONSES_ITEM.REASONING]);
const PRIVATE_FIELDS = ["signature", "thoughtSignature", "reasoning_encrypted_content", "encrypted_content"];

// Strip foreign blocks before a translator can serialize them as text. Never change a shared history.
function cleanMessage(item, codex, chat = false) {
  if (!item || (!item.role && !isCall(item) && item.type !== RESPONSES_ITEM.MESSAGE)) return item;
  let clean = item;
  for (const field of chat ? [] : PRIVATE_FIELDS) {
    if (item[field] === undefined || (!codex && !codexValue(item[field]))) continue;
    if (clean === item) clean = { ...item };
    delete clean[field];
  }
  if (item.role !== ROLE.ASSISTANT || !Array.isArray(item.content)) return clean;
  const content = item.content.filter(part => !THOUGHT_TYPES.has(part?.type) ||
    (!codex && !codexValue(part.data) && !PRIVATE_FIELDS.some(field => codexValue(part[field]))));
  if (content.length === item.content.length) return clean;
  return content.length || item.tool_calls?.length ? { ...clean, content } : null;
}

export function isolateThinkingBlocks(body, codex) {
  if (!Array.isArray(body?.messages)) return body;
  const messages = body.messages.map(msg => cleanMessage(msg, codex, true));
  return messages.some((msg, i) => msg !== body.messages[i]) ? { ...body, messages: messages.filter(Boolean) } : body;
}

function isCall(item) {
  return item?.type === RESPONSES_ITEM.FUNCTION_CALL || item?.type === RESPONSES_ITEM.CUSTOM_TOOL_CALL;
}

// Hash only fields that survive a client round trip. Never retain text or tool arguments.
function itemHash(item) {
  if (isCall(item) && typeof item.call_id === "string" && item.call_id) {
    let args = item.arguments ?? item.input;
    if (typeof args === "string") {
      try { args = JSON.parse(args); } catch { /* Freeform tool input stays a string. */ }
    }
    return digest(JSON.stringify([item.call_id, item.name, args]));
  }
  if (item?.type === RESPONSES_ITEM.FUNCTION_CALL_OUTPUT || item?.type === RESPONSES_ITEM.CUSTOM_TOOL_CALL_OUTPUT) {
    return digest(JSON.stringify([item.type, item.call_id, item.output]));
  }
  if (item?.role !== ROLE.USER && item?.role !== ROLE.ASSISTANT) return null;
  const content = item.content;
  if (typeof content === "string") return content ? digest(JSON.stringify([item.role, content])) : null;
  if (!Array.isArray(content) || !content.length) return null;
  const parts = content.map(part => typeof part?.text === "string" ? part.text : part);
  return digest(JSON.stringify([item.role, parts.length === 1 ? parts[0] : parts]));
}

// Only the current response is buffered. Owner records contain no message or tool content.
function remember(items, scope) {
  let prefix = scope.prefix || scope.owner;
  const changes = [];
  let pending = [];
  for (const [, { value, marker }] of [...items].sort(([a], [b]) => a - b)) {
    if (value) {
      const id = digest(value);
      const prior = readThinking(OWNER, id);
      if (prior && (prior.owner !== scope.owner || prior.rejected)) continue;
      const owner = { owner: scope.owner, provider: scope.provider };
      changes.push({ kind: OWNER, id, value: owner });
      if (scope.replay && !pending.some(item => item.value === value)) pending.push({ owner, value });
      continue;
    }
    prefix = digest(prefix + marker);
    for (const item of pending) item.owner.anchor = prefix;
    if (pending.length) changes.push({ kind: ANCHOR, id: prefix, value: pending.map(item => item.value) });
    else if (readThinking(ANCHOR, prefix)) changes.push({ kind: ANCHOR, id: prefix, value: null });
    pending = [];
  }
  writeThinking(changes);
}

// One bounded, pass-through observer before the streaming and buffered paths diverge.
export function captureReasoning(response, scope) {
  if (!scope || !response?.ok || !response.body) return response;
  const contentType = response.headers.get("content-type") || "";
  const json = contentType.includes("application/json");
  if (contentType && !json && !contentType.includes("text/event-stream")) return response;
  const items = new Map();
  const decoder = new TextDecoder();
  let size = 0, pending = "", eventName = "", stopped = false;

  function collect(item, index) {
    if (!item || stopped || !Number.isSafeInteger(index) || index < 0) return;
    const value = item.type === RESPONSES_ITEM.REASONING ? item.encrypted_content : null;
    const marker = scope.replay && !value && (isCall(item) || item.role === ROLE.ASSISTANT) && itemHash(item);
    if (!marker && (typeof value !== "string" || !value)) return;
    size += marker ? marker.length : value.length;
    if (items.size >= MAX_ITEMS || size > MAX_TURN_CHARS) stopped = true;
    else items.set(index, marker ? { marker } : { value });
  }

  function complete(result) {
    if (result && !result.error && (!result.status || result.status === RESPONSES_STATUS.COMPLETED)) {
      if (Array.isArray(result.output)) result.output.forEach((item, i) => { if (!items.has(i)) collect(item, i); });
      if (!stopped) remember(items, scope);
    }
    stopped = true;
  }

  function read(chunk) {
    if (stopped) return;
    try {
      pending += decoder.decode(chunk, { stream: !!chunk });
      if (json) {
        if (pending.length > MAX_TURN_CHARS) stopped = true;
        else if (!chunk) complete(JSON.parse(pending));
        return;
      }
      const lines = pending.split("\n");
      pending = chunk ? lines.pop() : "";
      for (const line of lines) {
        if (stopped || line.length > MAX_TURN_CHARS) { stopped = true; break; }
        if (line.startsWith("event:")) eventName = line.slice(6).trim();
        if (!line.startsWith("data:")) continue;
        const event = parseSSELine(line);
        const type = event?.type || eventName;
        eventName = "";
        if (!event || event.error || type === "error" || type === RESPONSES_EVENT.FAILED || type === RESPONSES_EVENT.INCOMPLETE) stopped = true;
        else if (type === RESPONSES_EVENT.OUTPUT_ITEM_DONE) collect(event.item, event.output_index ?? items.size);
        else if (type === RESPONSES_EVENT.COMPLETED || type === RESPONSE_DONE) complete(event.response);
      }
      if (pending.length > MAX_TURN_CHARS) stopped = true;
    } catch {
      // Discard a malformed turn without interrupting the client.
      stopped = true;
    } finally {
      if (stopped) { pending = ""; items.clear(); }
    }
  }
  return new Response(response.body.pipeThrough(new TransformStream({
    transform(chunk, controller) { read(chunk); controller.enqueue(chunk); },
    flush() { read(); },
  })), response);
}

// Strip on a copy: another combo member may still need the original history.
export function prepareReasoningInput(input, scope) {
  if (!Array.isArray(input) || !scope) return input;
  const result = [];
  const outputs = new Set();
  const present = new Set();
  if (scope.replay) {
    for (const item of input) {
      if (item?.type === RESPONSES_ITEM.FUNCTION_CALL_OUTPUT || item?.type === RESPONSES_ITEM.CUSTOM_TOOL_CALL_OUTPUT) outputs.add(item.call_id);
      if (item?.type === RESPONSES_ITEM.REASONING) present.add(item.encrypted_content);
    }
  }
  let prefix = scope.owner;
  let hasReasoning = false;
  for (const item of input) {
    if (item?.type === RESPONSES_ITEM.REASONING) {
      if (item.encrypted_content !== undefined && canKeep(item, scope)) {
        result.push(scope.codex ? { type: item.type, encrypted_content: item.encrypted_content, summary: Array.isArray(item.summary) ? item.summary : [] } : item);
        hasReasoning = true;
      } else if (!scope.codex && item.encrypted_content === undefined && !codexValue(item.signature) && !codexValue(item.reasoning_encrypted_content)) {
        result.push(item);
      } else if (Array.isArray(item.summary) && item.summary.length) {
        result.push({ type: item.type, summary: item.summary });
      }
      continue;
    }
    if (scope.replay) {
      const marker = itemHash(item);
      const key = marker && digest(prefix + marker);
      if (key) prefix = key;
      const matched = isCall(item) ? outputs.has(item.call_id) : item?.role === ROLE.ASSISTANT;
      const values = key && matched && !hasReasoning && !scope.accountChanged && readThinking(ANCHOR, key);
      if (Array.isArray(values)) {
        for (const value of values) {
          if (present.has(value) || !canKeep({ encrypted_content: value }, scope)) continue;
          const last = result.at(-1);
          if (last?.type === RESPONSES_ITEM.REASONING && !last.encrypted_content) {
            result[result.length - 1] = { ...last, encrypted_content: value };
          } else {
            result.push({ type: RESPONSES_ITEM.REASONING, encrypted_content: value, summary: [] });
          }
          present.add(value);
        }
      }
    }
    hasReasoning = false;
    if (scope.codex && (item?.type === CLAUDE_BLOCK.THINKING || item?.type === CLAUDE_BLOCK.REDACTED_THINKING)) continue;
    const clean = cleanMessage(item, scope.codex);
    if (clean !== null) result.push(clean);
  }
  scope.prefix = prefix;
  return result;
}

export function rejectReasoningInput(input, scope) {
  const changes = [];
  for (const item of input) {
    if (item?.type !== RESPONSES_ITEM.REASONING || typeof item.encrypted_content !== "string" || !item.encrypted_content) continue;
    const id = digest(item.encrypted_content);
    const prior = readThinking(OWNER, id);
    if (!prior || prior.owner !== scope.owner) continue;
    if (prior.anchor) changes.push({ kind: ANCHOR, id: prior.anchor, value: null });
    changes.push({ kind: OWNER, id, value: { owner: scope.owner, provider: scope.provider, rejected: true } });
  }
  writeThinking(changes);
}
