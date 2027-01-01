import { createHash } from "node:crypto";
import { readThinking, writeThinking } from "../../src/lib/db/repos/thinkingRepo.js";
import { FORMATS } from "../translator/formats.js";
import {
  ROLE, GEMINI_ROLE, OPENAI_BLOCK, OPENAI_FINISH, CLAUDE_BLOCK, GEMINI_FINISH, RESPONSES_ITEM,
  CHAT_SIGNATURE, CLAUDE_SIGNATURE_FIELDS, DETAIL_SIGNATURE_FIELDS, REASONING_DETAIL,
  THINKING_FIELD, THOUGHT_FIELDS, PRIVATE_REASONING_FIELDS,
} from "../translator/schema/index.js";
import { extractClientSessionId } from "../utils/sessionManager.js";
import { parseSSELine } from "../utils/streamHelpers.js";
import {
  DEFAULT_THINKING_AG_SIGNATURE, DEFAULT_THINKING_GEMINI_CLI_SIGNATURE,
  DEFAULT_THINKING_VERTEX_SIGNATURE, DEFAULT_THINKING_CLAUDE_SIGNATURE, GEMINI_IMPORTED_HISTORY,
} from "../config/defaultThinkingSignature.js";
import { PROVIDERS } from "../providers/index.js";
import { resolveThinkingReplay } from "../providers/schema.js";
import { THINKING_LIMITS } from "../config/runtimeConfig.js";

const PLACEHOLDERS = new Set([DEFAULT_THINKING_AG_SIGNATURE, DEFAULT_THINKING_GEMINI_CLI_SIGNATURE,
  DEFAULT_THINKING_VERTEX_SIGNATURE, DEFAULT_THINKING_CLAUDE_SIGNATURE, GEMINI_IMPORTED_HISTORY]);
const TURN = "signed-turn";
export const CODEX_PREFIX = "gAAAA";
const { SIGNATURE, THOUGHT, THOUGHT_CAMEL, ENCRYPTED } = THINKING_FIELD;
const {
  toolPaths: TOOL_PATHS, idDelimiter: SIGNED_ID_DELIMITER,
  content: REASONING_CONTENT, details: DETAILS, blocks: THINKING_BLOCKS,
} = CHAT_SIGNATURE;
export const ISSUER = "thinking-issuer";
export const { frameChars: MAX_FRAME_CHARS, items: MAX_THINKING_ITEMS } = THINKING_LIMITS;
const MAX_STREAM_CHARS = THINKING_LIMITS.streamChars;

export function digest(value) {
  return createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex");
}

export function isSignature(value, limit = MAX_FRAME_CHARS) {
  return typeof value === "string" && value.length <= limit && !!value.trim() && !PLACEHOLDERS.has(value);
}

// Only explicit conversations qualify for replay. Never fall back to an account-wide session.
export function reasoningScope({ provider = FORMATS.CODEX, model, connectionId, credentials, headers = credentials?.rawHeaders,
  body, apiKey, sourceFormat, targetFormat, accountChanged }) {
  const session = extractClientSessionId(headers, body, provider, true);
  const connection = connectionId || credentials?.connectionId;
  const account = credentials?.providerSpecificData;
  const workspace = account?.workspaceId || account?.chatgptAccountId || account?.accountId;
  const transport = PROVIDERS[provider];
  const format = targetFormat || transport?.format;
  const policy = resolveThinkingReplay(transport, format, model);
  const codex = policy.protocol === "codex";
  const native = Array.isArray(body?.input);
  const shared = policy.scope === "session" && !!session && policy.enabled;
  const client = [apiKey, session, headers?.["x-claude-code-session-id"], headers?.["x-claude-code-agent-id"]];
  const sessionKey = session && digest(shared ? client : [workspace, ...client, credentials?.projectId, account?.projectId]);
  const owner = digest([provider, shared ? null : connection, model, sessionKey || [workspace, apiKey, body?.prompt_cache_key], format]);
  const capture = Boolean(policy.enabled && connection && model && session && !body?._compact && !body?.previous_response_id &&
    !body?.previous_interaction_id && !body?.conversation && !(body?.n > 1));
  const trackIssuer = Boolean(policy.enabled && policy.adapter === "responses" && connection && model && !body?._compact);
  const allowHistory = !accountChanged || shared;
  const replay = capture && allowHistory;
  const translated = policy.adapter === "responses" && !native &&
    (sourceFormat === FORMATS.CLAUDE || sourceFormat === FORMATS.OPENAI);
  return { provider, model, connectionId: connection, codex, format, sourceFormat, owner, sessionKey,
    policy, capture, trackIssuer, replay, allowHistory, translated, native, gemini: policy.adapter === "gemini" };
}

export function issuerMatches(value, scope, limit) {
  if (!isSignature(value, limit)) return false;
  const record = readThinking(ISSUER, digest(value));
  if (!record) return null;
  return !record.rejected && (record.owner || record) === scope?.owner;
}

export function issuerChanges(values, scope) {
  const changes = [];
  for (const value of new Set(values)) {
    if (!isSignature(value)) continue;
    const id = digest(value);
    const previous = readThinking(ISSUER, id);
    if (previous && (previous.rejected || (previous.owner || previous) !== scope.owner)) return null;
    changes.push({ kind: ISSUER, id, value: scope.owner });
  }
  return changes;
}

// One reader, no tee: backpressure, cancellation and the original bytes belong to the client.
export function observeThinking(response, collect) {
  if (!response?.ok || !response.body || response.bodyUsed) return response;
  const type = response.headers.get("content-type") || "";
  const json = type.includes("application/json");
  if (type && !json && !type.includes("text/event-stream")) return response;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "", eventName = "", size = 0;
  function read(chunk) {
    if (!collect) return;
    try {
      pending += decoder.decode(chunk, { stream: !!chunk });
      if (json) {
        if (pending.length > MAX_FRAME_CHARS) collect = null;
        else if (!chunk) collect(JSON.parse(pending), true);
        return;
      }
      const lines = pending.split("\n");
      pending = chunk ? lines.pop() : "";
      for (const line of lines) {
        size += line.length;
        if (line.length > MAX_FRAME_CHARS || size > MAX_STREAM_CHARS) { collect = null; break; }
        if (line.startsWith("event:")) eventName = line.slice(6).trim();
        if (!line.startsWith("data:")) continue;
        const event = parseSSELine(line);
        if (!event || event.error || event.type === "error" || eventName === "error" ||
            collect(event, false, event.type || eventName) === false) { collect = null; break; }
        eventName = "";
      }
      if (pending.length > MAX_FRAME_CHARS) collect = null;
    } catch {
      // Discard an unreadable turn without interrupting the stream or logging its contents.
      collect = null;
    } finally {
      if (!collect) pending = "";
    }
  }
  return new Response(response.body.pipeThrough(new TransformStream({
    transform(chunk, controller) { read(chunk); controller.enqueue(chunk); },
    flush() { read(); },
  })), response);
}

export const isClaudeThinkingBlock = part => CLAUDE_SIGNATURE_FIELDS.has(part?.type);
export function claudeSignedValue(part) {
  const key = CLAUDE_SIGNATURE_FIELDS.get(part?.type);
  return key && part[key];
}

const signedDetail = part => part?.type === REASONING_DETAIL.ENCRYPTED || part?.[SIGNATURE] != null;
const CHAT_DELTA_FIELDS = [...CHAT_SIGNATURE.fields, { key: REASONING_CONTENT }];
const DETAIL_DELTA_FIELDS = new Set(["text", ...DETAIL_SIGNATURE_FIELDS.values(), "summary"]);

function thoughtField(part) {
  for (const key of THOUGHT_FIELDS) if (part?.[key] != null) return key;
}

function thought(part) {
  const key = thoughtField(part);
  return key && part[key];
}

function toolMetadata(call) {
  const fields = {};
  for (const path of TOOL_PATHS) {
    const value = path.reduce((o, key) => o?.[key], call)?.[THOUGHT];
    if (isSignature(value)) fields[path[0]] = value;
  }
  return fields;
}

function withToolMetadata(call, fields = {}) {
  if (!call || typeof call !== "object") return call;
  const result = { ...call };
  if (call.function) result.function = { ...call.function };
  for (const [key, subkey] of TOOL_PATHS) {
    const original = subkey ? call?.[key]?.[subkey] : call?.[key];
    if (original?.[THOUGHT] == null && !fields[key]) continue;
    const target = { ...original };
    if (fields[key]) target[THOUGHT] = fields[key];
    else delete target[THOUGHT];
    if (subkey) {
      result[key] = { ...call[key] };
      if (Object.keys(target).length) result[key][subkey] = target;
      else delete result[key][subkey];
    } else result[key] = target;
    if (!Object.keys(result[key]).length) delete result[key];
  }
  return result;
}

// Do not pass an opaque Chat extension through a lossy translation or into another backend.
export function cleanChatMessage(msg) {
  if (!msg || typeof msg !== "object") return msg;
  const clean = { ...msg };
  for (const field of PRIVATE_REASONING_FIELDS) delete clean[field];
  if (msg.reasoning && typeof msg.reasoning === "object" && !Array.isArray(msg.reasoning)) {
    clean.reasoning = { ...msg.reasoning };
    for (const field of PRIVATE_REASONING_FIELDS) delete clean.reasoning[field];
  }
  if (Array.isArray(msg[DETAILS]) && msg[DETAILS].some(signedDetail)) delete clean[DETAILS];
  if (msg[THINKING_BLOCKS] !== undefined) delete clean[THINKING_BLOCKS];
  if (Array.isArray(msg.tool_calls)) clean.tool_calls = msg.tool_calls.map(call => {
    const copy = withToolMetadata(call);
    if (typeof copy?.id === "string") copy.id = copy.id.split(SIGNED_ID_DELIMITER, 1)[0];
    return copy;
  });
  if (typeof clean.tool_call_id === "string") clean.tool_call_id = clean.tool_call_id.split(SIGNED_ID_DELIMITER, 1)[0];
  return clean;
}

export const THOUGHT_TYPES = new Set([...CLAUDE_SIGNATURE_FIELDS.keys(), RESPONSES_ITEM.REASONING]);

// Remove incompatible blocks before a translator can stringify them into visible text.
export function isolateThinkingBlocks(body, scope) {
  if (!Array.isArray(body?.messages)) return body;
  const messages = [];
  for (const original of body.messages) {
    const msg = cleanChatMessage(original);
    const details = original?.[DETAILS];
    if (scope.policy.preserveDetails && scope.sourceFormat === FORMATS.OPENAI && scope.format === FORMATS.OPENAI &&
        scope.allowHistory && msg?.role === ROLE.ASSISTANT && Array.isArray(details) && details.length &&
        details.length <= MAX_THINKING_ITEMS && details.some(signedDetail)) {
      const captured = chatPayload({ [DETAILS]: details }, scope.policy);
      if (captured?.signatures.every(value => issuerMatches(value, scope) !== false)) msg[DETAILS] = details;
    }
    if (msg?.role === ROLE.ASSISTANT && msg.content && typeof msg.content === "object") {
      const parts = Array.isArray(msg.content) ? msg.content : [msg.content];
      const filtered = parts.filter(part => {
        if (!THOUGHT_TYPES.has(part?.type)) return true;
        if (part.type === RESPONSES_ITEM.REASONING) return false;
        if (scope.codex || scope.format === FORMATS.OPENAI_RESPONSES) return false;
        const value = claudeSignedValue(part);
        if (!value) return part.type === CLAUDE_BLOCK.THINKING && !part[ENCRYPTED] && !part[THOUGHT_CAMEL];
        if (scope.format !== FORMATS.CLAUDE || scope.sourceFormat !== FORMATS.CLAUDE || !scope.allowHistory || scope.policy.textOnly) return false;
        return isSignature(value) && !value.startsWith(CODEX_PREFIX) && issuerMatches(value, scope) !== false;
      });
      if (scope.format === FORMATS.CLAUDE && filtered.length !== parts.length && parts.some(p => isClaudeThinkingBlock(p) && !filtered.includes(p))) {
        msg.content = filtered.filter(p => !isClaudeThinkingBlock(p));
      } else msg.content = filtered;
      if (!msg.content.length && parts.length && !msg.tool_calls?.length) continue;
      msg.content = msg.content.map(p => p && typeof p === "object" ? { ...p } : p);
    }
    messages.push(msg);
  }
  return { ...body, messages };
}

function argumentsValue(args) {
  if (typeof args !== "string") return args ?? {};
  try { return JSON.parse(args); } catch { return args; }
}

// Bind to the visible prefix and the entire ordered call group, not a reusable tool id alone.
function marker(message, gemini) {
  if (gemini) {
    const parts = message.parts;
    if (!Array.isArray(parts) || parts.some(p => !p || typeof p !== "object")) return null;
    const calls = parts.filter(p => p?.functionCall).map(({ functionCall: c }) => [c.name, c.args ?? {}]);
    const text = parts.filter(p => !p?.thought && typeof p?.text === "string").map(p => p.text).join("");
    if (message.role !== GEMINI_ROLE.MODEL) return [message.role, parts];
    if (parts.some(p => p.inlineData || p.inline_data || p.fileData || p.functionResponse || (p.functionCall && !p.functionCall.name))) return null;
    return text || calls.length ? [message.role, text, calls] : null;
  }
  if (message.role !== ROLE.ASSISTANT) return [message.role, message.tool_call_id, message.name, message.content];
  if (message.tool_calls != null && (!Array.isArray(message.tool_calls) || message.tool_calls.length > MAX_THINKING_ITEMS ||
      message.tool_calls.some(c => typeof c?.id !== "string" || !c.id || !c.function?.name))) return null;
  if (Array.isArray(message.content) && message.content.some(p => p?.type !== OPENAI_BLOCK.TEXT && !isClaudeThinkingBlock(p))) return null;
  const calls = (message.tool_calls || []).map(c => [String(c.id).split(SIGNED_ID_DELIMITER, 1)[0], c.function.name, argumentsValue(c.function.arguments)]);
  if (new Set(calls.map(c => c[0])).size !== calls.length) return null;
  const text = Array.isArray(message.content) ? message.content.filter(p => p?.type === OPENAI_BLOCK.TEXT).map(p => p.text).join("") : message.content;
  return text || calls.length ? [message.role, text || "", calls] : null;
}

export function historySeed(scope, body) {
  return digest([scope.owner, body.system, body.systemInstruction, body.instructions, body.tools, body.tool_choice,
    body.response_format, body.text?.format]);
}

function chatPayload(msg, policy) {
  if (policy.textOnly) {
    const text = msg[REASONING_CONTENT];
    if (typeof text !== "string" || !text.trim()) return null;
    return { signatures: [], payload: { fields: { [REASONING_CONTENT]: text }, calls: [], blocks: [] } };
  }
  const fields = {};
  for (const { key } of CHAT_SIGNATURE.fields) if (isSignature(msg[key])) fields[key] = msg[key];
  const signatures = Object.values(fields);
  const details = msg[DETAILS];
  if (Array.isArray(details) && details.length && (policy.preserveDetails || details.some(signedDetail))) {
    if (details.length > MAX_THINKING_ITEMS) return null;
    for (const part of details) {
      if (!part || typeof part !== "object" || Array.isArray(part)) return null;
      if (!signedDetail(part)) continue;
      const key = part.type ? DETAIL_SIGNATURE_FIELDS.get(part.type) : SIGNATURE;
      if (!key || !isSignature(part[key])) return null;
      signatures.push(part[key]);
    }
    fields[DETAILS] = details;
  }
  const thinkingBlocks = msg[THINKING_BLOCKS];
  if (Array.isArray(thinkingBlocks) && thinkingBlocks.length) {
    for (const block of thinkingBlocks) {
      const value = claudeSignedValue(block);
      if (!isSignature(value)) return null;
      signatures.push(value);
    }
    fields[THINKING_BLOCKS] = thinkingBlocks;
  }
  const calls = (msg.tool_calls || []).map(call => {
    const fields = toolMetadata(call);
    if (typeof call.id === "string" && call.id.includes(SIGNED_ID_DELIMITER)) {
      const value = call.id.slice(call.id.indexOf(SIGNED_ID_DELIMITER) + SIGNED_ID_DELIMITER.length);
      if (isSignature(value)) fields.suffix = value;
    }
    return fields;
  });
  for (const call of calls) signatures.push(...Object.values(call));
  const blocks = [];
  if (Array.isArray(msg.content)) msg.content.forEach((p, index) => {
    if (p?.type !== CLAUDE_BLOCK.THINKING || !Array.isArray(p.thinking) || !isSignature(p[SIGNATURE])) return;
    signatures.push(p[SIGNATURE]);
    blocks.push({ index, block: p });
  });
  if (!signatures.length && !fields[DETAILS]) return null;
  if (typeof msg[REASONING_CONTENT] === "string" && CHAT_SIGNATURE.fields.some(({ key, withContent }) => withContent && fields[key])) {
    fields[REASONING_CONTENT] = msg[REASONING_CONTENT];
  }
  return { signatures, payload: { fields, calls, blocks } };
}

// Preserve part boundaries without saving the user's visible text or tool arguments.
function geminiPayload(msg) {
  const entries = [], signatures = [];
  let ordinal = 0;
  for (const part of msg.parts) {
    const key = thoughtField(part);
    const entry = {};
    if (key) {
      const value = part[key];
      if (!isSignature(value)) return null;
      signatures.push(value);
      entry[key] = value;
    }
    if (part.functionCall) {
      entry.ordinal = ordinal++;
      entry.id = part.functionCall.id;
    } else if (part.thought) {
      if (!key) continue;
      entry.thought = true;
      entry.text = part.text;
    } else if (typeof part.text === "string") {
      entry.length = part.text.length;
    } else if (!key || Object.keys(part).length !== 1) return null;
    entries.push(entry);
  }
  return signatures.length ? { signatures, payload: { entries } } : null;
}

function applyGemini(turn, entries) {
  if (turn.parts.some(part => thought(part) || part.thought)) return turn;
  const calls = turn.parts.filter(part => part.functionCall);
  const text = turn.parts.map(part => part.text || "").join("");
  const parts = [];
  let cursor = 0;
  for (const { ordinal, id, length, ...part } of entries) {
    if (ordinal != null) {
      const call = calls[ordinal];
      if (!call || (id && call.functionCall.id && id !== call.functionCall.id)) return turn;
      parts.push({ ...call, ...part });
    } else if (length != null) {
      parts.push({ text: text.slice(cursor, cursor + length), ...part });
      cursor += length;
    } else parts.push(part);
  }
  return cursor === text.length ? { ...turn, parts } : turn;
}

function applyChat(msg, { fields, calls, blocks }, policy) {
  if (policy.textOnly && msg[REASONING_CONTENT]?.trim?.()) return msg;
  const result = { ...msg, ...fields };
  if (policy.preserveDetails && msg[DETAILS]?.length) result[DETAILS] = msg[DETAILS];
  if (calls.length) result.tool_calls = msg.tool_calls.map((call, i) => {
    const restored = withToolMetadata(call, calls[i]);
    if (calls[i]?.suffix) restored.id += SIGNED_ID_DELIMITER + calls[i].suffix;
    return restored;
  });
  if (blocks.length) {
    const content = Array.isArray(msg.content) ? [...msg.content] : [{ type: OPENAI_BLOCK.TEXT, text: msg.content }];
    for (const { index, block } of blocks) {
      if (index > content.length) return msg;
      content.splice(index, 0, block);
    }
    result.content = content;
  }
  return result;
}

export function prepareSignedTurns(body, scope) {
  if (scope.policy.adapter !== "chat" && !scope.gemini) return;
  if (!scope.capture && !scope.gemini) return;
  const target = scope.gemini && body.request ? (body.request = { ...body.request }) : body;
  const key = scope.gemini ? "contents" : "messages";
  if (!Array.isArray(target[key])) return;
  let prefix = scope.capture && historySeed(scope, target);
  const signedIds = new Map();
  target[key] = target[key].map(msg => {
    if (!msg) return msg;
    const assistant = msg.role === (scope.gemini ? GEMINI_ROLE.MODEL : ROLE.ASSISTANT);
    let clean = msg;
    if (scope.gemini && Array.isArray(msg.parts)) {
      clean = { ...msg, parts: msg.parts.map(part => {
        const value = thought(part);
        if (value == null || (assistant && scope.allowHistory && isSignature(value) && issuerMatches(value, scope) !== false)) return part;
        const copy = { ...part };
        for (const field of THOUGHT_FIELDS) delete copy[field];
        return copy;
      }) };
    }
    if (!prefix) return clean;
    const visible = marker(clean, scope.gemini);
    if (!visible) { prefix = null; return clean; }
    prefix = digest([prefix, visible]);
    if (!assistant) {
      if (msg.role === ROLE.TOOL && signedIds.has(msg.tool_call_id)) {
        const tool_call_id = signedIds.get(msg.tool_call_id);
        signedIds.delete(msg.tool_call_id);
        return { ...clean, tool_call_id };
      }
      return clean;
    }
    if (!scope.replay) return clean;
    const saved = readThinking(TURN, prefix);
    if (!saved) return clean;
    if (scope.gemini) return applyGemini(clean, saved.entries);
    if (scope.policy.textOnly && (!target.tools?.length || target.thinking?.type === "disabled")) return clean;
    const restored = applyChat(clean, saved, scope.policy);
    restored.tool_calls?.forEach((call, i) => {
      if (call.id !== clean.tool_calls[i].id) signedIds.set(clean.tool_calls[i].id, call.id);
    });
    return restored;
  });
  scope.prefix = prefix;
}

// Final wire step only: never include the migration marker in the history key or stored turn.
export function completeImportedToolHistory(body, scope) {
  if (!scope.gemini || !scope.policy.enabled || !scope.policy.importedToolFallback) return;
  const fallback = scope.policy.importedToolFallback(scope.model);
  const contents = (body.request ?? body).contents;
  if (!fallback || !Array.isArray(contents)) return;

  for (const [index, turn] of contents.entries()) {
    if (turn?.role !== GEMINI_ROLE.MODEL || !Array.isArray(turn.parts)) continue;
    const next = contents[index + 1];
    if (next?.role !== GEMINI_ROLE.USER || !Array.isArray(next.parts)) continue;
    // A parallel group has one signed position, on its first call only.
    const first = turn.parts.findIndex(part => part?.functionCall);
    if (first < 0 || thought(turn.parts[first])) continue;
    const call = turn.parts[first].functionCall;
    const reply = next.parts.find(part => part?.functionResponse)?.functionResponse;
    if (!call.name || reply?.name !== call.name || (reply.id && call.id && reply.id !== call.id)) continue;
    const parts = [...turn.parts];
    parts[first] = { ...parts[first], [THOUGHT_CAMEL]: fallback };
    contents[index] = { ...turn, parts };
  }
}

function rememberTurn(scope, msg) {
  if (!scope.prefix) return;
  const visible = marker(msg, scope.gemini);
  if (!visible) return;
  const id = digest([scope.prefix, visible]);
  const captured = scope.gemini ? geminiPayload(msg) : chatPayload(msg, scope.policy);
  if (!captured) {
    if (readThinking(TURN, id)) writeThinking([{ kind: TURN, id, value: null }]);
    return;
  }
  const { signatures, payload } = captured;
  if (signatures.length > MAX_THINKING_ITEMS || JSON.stringify(payload).length > MAX_FRAME_CHARS) return;
  const changes = issuerChanges(signatures, scope);
  if (changes) writeThinking([...changes, { kind: TURN, id, value: payload }]);
}

function mergeDetails(details, incoming) {
  for (const part of incoming) {
    if (!part || typeof part !== "object" || Array.isArray(part)) return false;
    const index = part.index == null ? -1 : details.findIndex(detail => detail.index === part.index &&
      (!part.type || !detail.type || detail.type === part.type) && (!part.id || !detail.id || detail.id === part.id));
    if (index < 0) {
      if (details.length >= MAX_THINKING_ITEMS) return false;
      details.push({ ...part });
      continue;
    }
    const current = details[index];
    const merged = { ...current, ...Object.fromEntries(Object.entries(part).filter(([, value]) => value != null)) };
    for (const key of DETAIL_DELTA_FIELDS) {
      if (typeof part[key] === "string") merged[key] = (current[key] || "") + part[key];
    }
    details[index] = merged;
  }
  return true;
}

function mergeChatDelta(message, delta) {
  for (const { key, replace, rejectConflict } of CHAT_DELTA_FIELDS) {
    if (typeof delta[key] !== "string" || !delta[key]) continue;
    if (rejectConflict && message[key] && message[key] !== delta[key]) return false;
    message[key] = replace ? delta[key] : (message[key] || "") + delta[key];
  }
  if (typeof delta.content === "string") message.content = (message.content || "") + delta.content;
  if (Array.isArray(delta.content)) (message.content ??= []).push(...delta.content);
  if (Array.isArray(delta[DETAILS]) && !mergeDetails(message[DETAILS] ??= [], delta[DETAILS])) return false;
  if (Array.isArray(delta[THINKING_BLOCKS])) (message[THINKING_BLOCKS] ??= []).push(...delta[THINKING_BLOCKS]);
  for (const part of delta.tool_calls || []) {
    const calls = message.tool_calls ??= [];
    const index = part.index ?? 0;
    if (!Number.isSafeInteger(index) || index < 0 || index >= MAX_THINKING_ITEMS) return false;
    const call = calls[index] ?? { function: {} };
    if (part.id) call.id = part.id;
    for (const field of ["name", "arguments"]) {
      if (typeof part.function?.[field] === "string") call.function[field] = (call.function[field] || "") + part.function[field];
    }
    calls[index] = withToolMetadata(call, { ...toolMetadata(call), ...toolMetadata(part) });
  }
  return true;
}

export function captureSignedTurns(response, scope) {
  if (!scope.capture || !scope.prefix || (!scope.gemini && scope.policy.adapter !== "chat")) return response;
  const message = scope.gemini ? { role: GEMINI_ROLE.MODEL, parts: [] } : { role: ROLE.ASSISTANT };
  return observeThinking(response, (event, json) => {
    if (event.error || event.done) return false;
    if (scope.gemini) {
      const candidates = (event.response || event).candidates;
      if (!candidates?.length) return;
      if (candidates.length !== 1 || candidates[0].index > 0) return false;
      const candidate = candidates[0];
      for (const part of candidate.content?.parts || []) {
        const last = message.parts.at(-1);
        const isObj = part && typeof part === "object";
        const isPlainPart = isObj && !part.functionCall && !part.inlineData && !part.inline_data &&
          !part.fileData && !part.file_data && !part.functionResponse;
        const isPlainLast = last && !last.functionCall && !last.inlineData && !last.inline_data &&
          !last.fileData && !last.file_data && !last.functionResponse;
        if (typeof part?.text === "string" && typeof last?.text === "string" && !thought(part) && !thought(last) &&
            last.thought === part.thought && !part.functionCall && !last.functionCall) {
          last.text += part.text;
        } else if (last?.thought === true && part?.thought === true && isPlainPart && isPlainLast && !thought(last) &&
            (part.text === undefined || typeof part.text === "string") &&
            (last.text === undefined || typeof last.text === "string")) {
          if (typeof part.text === "string") last.text = (last.text || "") + part.text;
          for (const field of THOUGHT_FIELDS) {
            if (part[field] != null) last[field] = part[field];
          }
        } else {
          message.parts.push(isObj ? { ...part } : part);
        }
        if (message.parts.length > MAX_THINKING_ITEMS) return false;
      }
      if (!candidate.finishReason && !json) return;
      if (!candidate.finishReason || candidate.finishReason === GEMINI_FINISH.STOP) rememberTurn(scope, message);
      return false;
    }
    if (!event.choices?.length) return;
    if (event.choices.length !== 1 || event.choices[0].index > 0) return false;
    const choice = event.choices[0];
    if (choice.delta && !mergeChatDelta(message, choice.delta)) return false;
    if ((message[DETAILS]?.length || 0) + (message[THINKING_BLOCKS]?.length || 0) > MAX_THINKING_ITEMS) return false;
    if (!choice.finish_reason && !json) return;
    if (!choice.finish_reason || choice.finish_reason === OPENAI_FINISH.STOP || choice.finish_reason === OPENAI_FINISH.TOOL_CALLS) {
      rememberTurn(scope, { ...message, ...choice.message, role: ROLE.ASSISTANT });
    }
    return false;
  });
}
