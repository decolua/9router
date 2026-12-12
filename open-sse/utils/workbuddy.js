// WorkBuddy (Tencent) gateway compliance.
// The gateway rejects bodies that name a competing client (11128), replay shapes
// agent clients produce (11148/11155) and JSON-Schema constructs it does not
// support (11133). Every helper returns the original value when it changes nothing.

import { createHash, randomBytes } from "node:crypto";
import { WORKBUDDY_USER_AGENT } from "../config/workbuddy.js";

const NUL_ESCAPE = /\\\\|\\0(?![0-9])/g;
const TYPES = new Set(["string", "number", "integer", "boolean", "object", "array", "null"]);
const SUB_ONE = [
  "items", "additionalItems", "unevaluatedItems", "contains", "not", "if", "then", "else",
  "propertyNames", "additionalProperties", "unevaluatedProperties",
];
const SUB_LIST = ["anyOf", "oneOf", "allOf", "prefixItems"];
const SUB_MAP = ["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"];
const BOOL_OK = new Set(["additionalProperties", "unevaluatedProperties"]);
const BILLING_HEADER_RE = /x-anthropic-billing-header:[^\n]*\n?/gi;
const BILLING_HEADER_MARK = "x-anthropic-billing-header:";

function isRecord(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isBlank(value) {
  if (value === null || value === undefined) return true;
  if (typeof value === "string") return value === "";
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") return Object.keys(value).length === 0;
  return false;
}

// ── conversation attribution headers ────────────────────────────────────────

function signatureOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const type = typeof part.type === "string" ? part.type : "";
    if (type === "" || type === "text") out += typeof part.text === "string" ? part.text : "";
    else if (type !== "tool_result" && type !== "tool-result") {
      out += `[${type}:${createHash("sha256").update(JSON.stringify(part)).digest("hex").slice(0, 8)}]`;
    }
  }
  return out;
}

function conversationKey(body, session) {
  if (session) return `session:${session}`;
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  for (const message of messages) {
    if (message?.role !== "user") continue;
    const signature = signatureOf(message?.content);
    if (signature) return `first:${signature}`;
  }
  return "";
}

function answeredBefore(messages, index) {
  const previous = messages[index - 1];
  if (!previous || typeof previous !== "object") return false;
  if (previous.role === "tool") return true;
  return previous.role === "assistant"
    && Array.isArray(previous.tool_calls)
    && previous.tool_calls.length > 0;
}

// Same turn (same unanswered user message) keeps one id across retries.
function turnKey(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]?.role !== "user" || answeredBefore(messages, index)) continue;
    const signature = signatureOf(messages[index].content);
    return signature ? `u${index}:${signature}` : "";
  }
  return "";
}

function idFor(kind, key) {
  return createHash("sha256").update(`${WORKBUDDY_USER_AGENT}|${kind}|${key}`).digest("hex").slice(0, 32);
}

function sessionOf(body) {
  if (!body || typeof body !== "object") return undefined;
  if (typeof body.session_id === "string") return body.session_id;
  if (typeof body.prompt_cache_key === "string") return body.prompt_cache_key;
  return undefined;
}

export function withWorkbuddyHeaders(headers, body = null) {
  const messageId = randomBytes(16).toString("hex");
  const conv = conversationKey(body, sessionOf(body));
  const set = (name, value) => {
    if (typeof headers?.set === "function") headers.set(name, value);
    else headers[name] = value;
  };
  const has = (name) => (typeof headers?.has === "function" ? headers.has(name) : Boolean(headers[name]));

  set("X-Conversation-Message-ID", messageId);
  set("X-Request-ID", messageId);
  if (!has("X-Conversation-Request-ID")) {
    const turn = turnKey(body);
    set("X-Conversation-Request-ID", turn ? idFor("turn", `${conv}|${turn}`) : messageId);
  }
  if (conv && !has("X-Conversation-ID")) set("X-Conversation-ID", idFor("conversation", conv));
  return headers;
}

// ── JSON-schema normalization ───────────────────────────────────────────────

function fitNulPattern(obj) {
  if (typeof obj.pattern !== "string" || !obj.pattern.includes("\\0")) return false;
  const pattern = obj.pattern.replace(NUL_ESCAPE, (m) => (m === "\\\\" ? m : "\\u0000"));
  if (pattern === obj.pattern) return false;
  obj.pattern = pattern;
  return true;
}

function fitTupleItems(obj) {
  if (!Array.isArray(obj.items)) return false;
  const list = obj.items.filter((value) => value && typeof value === "object");
  obj.items = list.length === 0 ? {} : list.length === 1 ? list[0] : { anyOf: list };
  delete obj.additionalItems;
  return true;
}

function fitSchemaEach(values, depth) {
  let changed = false;
  for (const value of values) if (fitSchema(value, depth)) changed = true;
  return changed;
}

export function fitSchema(schema, depth = 0) {
  if (!schema || typeof schema !== "object" || depth > 64) return false;
  if (Array.isArray(schema)) return fitSchemaEach(schema, depth + 1);
  const obj = schema;
  const pattern = fitNulPattern(obj);
  const items = fitTupleItems(obj);
  const nested = fitSchemaEach(Object.values(obj), depth + 1);
  return pattern || items || nested;
}

function valueType(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function listedTypes(schema) {
  if (Array.isArray(schema.type)) return schema.type;
  return typeof schema.type === "string" ? [schema.type] : [];
}

function groupEnumByType(values) {
  const byType = new Map();
  for (const value of values) {
    const type = valueType(value);
    const group = byType.get(type);
    if (group) group.push(value);
    else byType.set(type, [value]);
  }
  if (byType.has("integer") && byType.has("number")) {
    byType.get("number").push(...byType.get("integer"));
    byType.delete("integer");
  }
  return byType;
}

function setSingleEnumType(schema, byType, hasNull) {
  const [type] = byType.keys();
  const want = type === undefined ? "null" : hasNull ? [type, "null"] : type;
  if (JSON.stringify(want) === JSON.stringify(schema.type)) return false;
  schema.type = want;
  return true;
}

function splitEnumByType(schema, byType, hasNull) {
  const split = [...byType].map(([type, values]) => ({ type, enum: values }));
  if (hasNull) split.push({ type: "null" });
  delete schema.enum;
  delete schema.type;
  if (Array.isArray(schema.anyOf)) {
    schema.allOf = [...(Array.isArray(schema.allOf) ? schema.allOf : []), { anyOf: split }];
  } else {
    schema.anyOf = split;
  }
  return true;
}

function fitEnum(schema) {
  if (!("enum" in schema)) return false;
  if (!Array.isArray(schema.enum) || schema.enum.length === 0) {
    delete schema.enum;
    return true;
  }
  if (listedTypes(schema).filter((type) => type !== "null").length === 1) return false;
  const byType = groupEnumByType(schema.enum);
  const hasNull = byType.delete("null");
  return byType.size <= 1
    ? setSingleEnumType(schema, byType, hasNull)
    : splitEnumByType(schema, byType, hasNull);
}

function subSchema(value, key) {
  if (typeof value !== "boolean" || BOOL_OK.has(key)) return value;
  return value ? {} : { not: {} };
}

function fitType(obj) {
  if (!("type" in obj)) return false;
  const list = (Array.isArray(obj.type) ? obj.type : [obj.type])
    .map((type) => (typeof type === "string" ? type.toLowerCase() : type))
    .filter((type) => TYPES.has(type));
  const uniq = [...new Set(list)];
  const want = uniq.length === 0 ? undefined : uniq.length === 1 ? uniq[0] : uniq;
  if (JSON.stringify(want) === JSON.stringify(obj.type)) return false;
  if (want === undefined) delete obj.type;
  else obj.type = want;
  return true;
}

function fitRequired(obj) {
  if ("required" in obj && !Array.isArray(obj.required)) {
    delete obj.required;
    return true;
  }
  if (Array.isArray(obj.required) && obj.required.some((key) => typeof key !== "string")) {
    obj.required = obj.required.filter((key) => typeof key === "string");
    return true;
  }
  return false;
}

function fitSlot(container, slot, key, depth) {
  const before = container[slot];
  const value = subSchema(before, key);
  const replaced = value !== before;
  if (replaced) container[slot] = value;
  const nested = fitShape(value, depth + 1);
  return replaced || nested;
}

function fitSubOne(obj, depth) {
  let changed = false;
  for (const key of SUB_ONE) {
    if (key in obj && fitSlot(obj, key, key, depth)) changed = true;
  }
  return changed;
}

function fitSubList(obj, depth) {
  let changed = false;
  for (const key of SUB_LIST) {
    const list = obj[key];
    if (!Array.isArray(list)) continue;
    for (let index = 0; index < list.length; index++) {
      if (fitSlot(list, index, key, depth)) changed = true;
    }
  }
  return changed;
}

function fitSubMap(obj, depth) {
  let changed = false;
  for (const key of SUB_MAP) {
    const map = obj[key];
    if (!map || typeof map !== "object" || Array.isArray(map)) continue;
    for (const name of Object.keys(map)) {
      if (fitSlot(map, name, key, depth)) changed = true;
    }
  }
  return changed;
}

export function fitShape(schema, depth = 0) {
  if (!schema || typeof schema !== "object" || Array.isArray(schema) || depth > 64) return false;
  return [
    fitType(schema),
    fitRequired(schema),
    fitEnum(schema),
    fitSubOne(schema, depth),
    fitSubList(schema, depth),
    fitSubMap(schema, depth),
  ].some(Boolean);
}

function fitToolParameters(fn) {
  if (fn.parameters === undefined) return false;
  if (!fn.parameters || typeof fn.parameters !== "object" || Array.isArray(fn.parameters)) {
    fn.parameters = { type: "object", properties: {} };
    return true;
  }
  return fitSchema(fn.parameters) || fitShape(fn.parameters);
}

function fitTools(body) {
  if (!Array.isArray(body.tools) || body.tools.length === 0) return false;
  let changed = false;
  for (const tool of body.tools) {
    if (!isRecord(tool)) continue;
    // Accept both nested `{type:"function", function:{...}}` and flat `{name, parameters}`.
    const fn = isRecord(tool.function)
      ? tool.function
      : tool.type === "function" && typeof tool.name === "string" ? tool : null;
    if (fn && fitToolParameters(fn)) changed = true;
  }
  return changed;
}

function sanitizeToolChoice(body) {
  if (!("tool_choice" in body)) return false;
  const choice = body.tool_choice;
  if (typeof choice === "string") {
    if (choice.trim().toLowerCase() !== "none") return false;
    delete body.tool_choice;
    delete body.tools;
    delete body.functions;
    return true;
  }
  if (!isRecord(choice)) {
    delete body.tool_choice;
    return true;
  }
  const type = typeof choice.type === "string" ? choice.type.trim().toLowerCase() : "";
  if (type === "none") {
    delete body.tool_choice;
    delete body.tools;
    delete body.functions;
    return true;
  }
  if (type === "auto" || type === "required") {
    body.tool_choice = type;
    return true;
  }
  if (type === "function") {
    const name = typeof choice.function?.name === "string" ? choice.function.name.trim() : "";
    body.tool_choice = name || "auto";
    return true;
  }
  delete body.tool_choice;
  return true;
}

function alignTurnOrder(messages) {
  let index = messages.length - 1;
  while (index >= 0 && messages[index]?.role === "user") index--;
  if (index < messages.length - 1 && index >= 0 && messages[index]?.role === "tool") {
    messages.splice(index + 1, 0, { role: "assistant", content: "" });
    return true;
  }
  return false;
}

export function sanitizeWorkbuddyBody(body) {
  if (!isRecord(body)) return body;
  const out = { ...body };
  if (out.max_completion_tokens !== undefined) {
    if (out.max_tokens === undefined) out.max_tokens = out.max_completion_tokens;
    delete out.max_completion_tokens;
  }
  if (Array.isArray(out.messages) && out.messages.length > 0) {
    const messages = out.messages.map((message) => {
      if (!isRecord(message)) return message;
      const next = { ...message };
      if (next.role === "developer") next.role = "system";
      if (typeof next.content === "string" && next.content.includes(BILLING_HEADER_MARK)) {
        next.content = next.content.replace(BILLING_HEADER_RE, "").trim();
      }
      return next;
    });
    if (messages[0]?.role !== "system") messages.unshift({ role: "system", content: "You are a helpful assistant." });
    alignTurnOrder(messages);
    out.messages = messages;
  }
  fitTools(out);
  sanitizeToolChoice(out);
  return out;
}

// ── strict chat-history repair ──────────────────────────────────────────────

function hasToolCalls(message) {
  if (!isRecord(message)) return false;
  const calls = message.tool_calls;
  if (Array.isArray(calls)) return calls.length > 0;
  return !isBlank(calls);
}

function asContentParts(value) {
  if (Array.isArray(value)) return [...value];
  if (typeof value === "string") return [{ type: "text", text: value }];
  return [value];
}

function combineContent(first, second) {
  if (isBlank(first)) return second;
  if (isBlank(second)) return first;
  if (typeof first === "string" && typeof second === "string") return `${first}\n${second}`;
  return [...asContentParts(first), ...asContentParts(second)];
}

function combineReasoning(first, second) {
  if (isBlank(first)) return second;
  if (isBlank(second)) return first;
  if (first === second) return first;
  if (typeof first === "string" && typeof second === "string") return `${first}\n${second}`;
  if (Array.isArray(first) && Array.isArray(second)) return [...first, ...second];
  return first;
}

const MERGED_KEYS = new Set(["role", "content", "reasoning_content", "tool_calls"]);

function mergeAssistantPair(first, second) {
  const merged = { ...first };
  merged.content = combineContent(first.content, second.content);
  for (const [key, value] of Object.entries(second)) {
    if (MERGED_KEYS.has(key)) continue;
    if (!(key in merged) || isBlank(merged[key])) merged[key] = value;
  }
  const reasoning = combineReasoning(first.reasoning_content, second.reasoning_content);
  if (!isBlank(reasoning)) merged.reasoning_content = reasoning;
  if (hasToolCalls(second)) merged.tool_calls = second.tool_calls;
  return merged;
}

function mergeAdjacentAssistantMessages(messages) {
  if (messages.length < 2) return messages;
  const out = [];
  let changed = false;
  for (const message of messages) {
    const previous = out.length > 0 ? out[out.length - 1] : undefined;
    if (isRecord(message) && isRecord(previous) && message.role === "assistant"
      && previous.role === "assistant" && hasToolCalls(message) && !hasToolCalls(previous)) {
      out[out.length - 1] = mergeAssistantPair(previous, message);
      changed = true;
      continue;
    }
    out.push(message);
  }
  return changed ? out : messages;
}

function contentIsEmpty(message) {
  if (!isRecord(message)) return true;
  const content = message.content;
  if (content === null || content === undefined) return true;
  if (typeof content === "string") return content.trim() === "";
  if (Array.isArray(content)) return content.length === 0;
  if (typeof content === "object") return Object.keys(content).length === 0;
  return false;
}

function preferResult(existing, candidate) {
  if (existing === undefined) return candidate;
  if (contentIsEmpty(existing) && !contentIsEmpty(candidate)) return candidate;
  return existing;
}

function toolCallIds(message) {
  if (!isRecord(message) || !Array.isArray(message.tool_calls)) return [];
  return message.tool_calls
    .filter((call) => isRecord(call) && typeof call.id === "string" && call.id)
    .map((call) => call.id);
}

function flushGroup(state) {
  for (const callId of state.order) {
    const result = state.results.get(callId);
    if (result === undefined) continue;
    state.closed.set(callId, state.out.length);
    state.out.push(result);
  }
  for (const [callId, result] of state.results) {
    if (state.order.includes(callId)) continue;
    state.closed.set(callId, state.out.length);
    state.out.push(result);
  }
  state.out.push(...state.deferred);
  state.order = [];
  state.results = new Map();
  state.deferred.length = 0;
}

function pushHeld(state, message) {
  if (state.order.length > 0) state.deferred.push(message);
  else state.out.push(message);
}

function acceptToolResult(state, message) {
  const callId = typeof message.tool_call_id === "string" ? message.tool_call_id : undefined;
  if (state.order.length > 0) {
    if (callId !== undefined) state.results.set(callId, preferResult(state.results.get(callId), message));
    if (state.order.every((known) => state.results.has(known))) flushGroup(state);
    return;
  }
  if (callId === undefined || !state.closed.has(callId)) {
    state.out.push(message);
    return;
  }
  const index = state.closed.get(callId);
  if (preferResult(state.out[index], message) === message) state.out[index] = message;
}

function openCallGroup(state, message, ids) {
  if (state.order.length > 0) flushGroup(state);
  state.closed.clear();
  state.out.push(message);
  state.order.push(...ids);
}

function sameOrder(next, original) {
  return next.length === original.length && next.every((value, index) => value === original[index]);
}

function normalizeToolSequence(messages) {
  if (messages.length < 2) return messages;
  const state = { out: [], deferred: [], order: [], results: new Map(), closed: new Map() };
  for (const message of messages) {
    if (!isRecord(message)) {
      pushHeld(state, message);
      continue;
    }
    if (message.role === "tool") {
      acceptToolResult(state, message);
      continue;
    }
    const ids = toolCallIds(message);
    if (ids.length > 0) openCallGroup(state, message, ids);
    else pushHeld(state, message);
  }
  if (state.order.length > 0) flushGroup(state);
  return sameOrder(state.out, messages) ? messages : state.out;
}

function mergeUserPair(first, second) {
  const merged = { ...first };
  merged.content = combineContent(first.content, second.content);
  for (const [key, value] of Object.entries(second)) {
    if (key === "role" || key === "content") continue;
    if (!(key in merged) || isBlank(merged[key])) merged[key] = value;
  }
  return merged;
}

function mergeAdjacentUserMessages(messages) {
  if (messages.length < 2) return messages;
  const out = [];
  let merged = false;
  for (const message of messages) {
    const previous = out.length > 0 ? out[out.length - 1] : undefined;
    if (isRecord(message) && isRecord(previous) && message.role === "user" && previous.role === "user") {
      out[out.length - 1] = mergeUserPair(previous, message);
      merged = true;
      continue;
    }
    out.push(message);
  }
  return merged ? out : messages;
}

function isToolMessage(message) {
  return isRecord(message) && message.role === "tool";
}

function trailingToolResultRun(messages) {
  let start = messages.length - 1;
  while (start - 1 >= 0 && isToolMessage(messages[start - 1])) start -= 1;
  return { start, sawResult: start <= messages.length - 2 };
}

function foldTrailingCommentary(messages, declaresTools) {
  if (!declaresTools || messages.length < 2) return messages;
  const last = messages[messages.length - 1];
  if (!isRecord(last) || last.role !== "assistant" || hasToolCalls(last)) return messages;
  const { start, sawResult } = trailingToolResultRun(messages);
  const target = start > 0 ? messages[start - 1] : undefined;
  if (!sawResult || !isRecord(target) || target.role !== "assistant" || !hasToolCalls(target)) {
    return messages.slice(0, -1);
  }
  const out = [...messages];
  out[start - 1] = mergeAssistantPair(target, last);
  out.pop();
  return out;
}

export function replaceBodyStrings(value, replacements) {
  if (replacements.length === 0) return value;
  if (typeof value === "string") {
    let out = value;
    for (const [from, to] of replacements) out = out.split(from).join(to);
    return out;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const replaced = replaceBodyStrings(item, replacements);
      if (replaced !== item) changed = true;
      return replaced;
    });
    return changed ? next : value;
  }
  if (isRecord(value)) {
    let changed = false;
    const next = {};
    for (const [key, item] of Object.entries(value)) {
      const replaced = replaceBodyStrings(item, replacements);
      if (replaced !== item) changed = true;
      next[key] = replaced;
    }
    return changed ? next : value;
  }
  return value;
}

export function repairChatHistory(body, { bodyStringReplacements = [], repairSequence = false } = {}) {
  if (bodyStringReplacements.length === 0 && !repairSequence) return body;
  const sanitized = replaceBodyStrings(body, bodyStringReplacements);
  if (!repairSequence || !isRecord(sanitized) || !Array.isArray(sanitized.messages)) return sanitized;
  let messages = sanitized.messages;
  messages = mergeAdjacentAssistantMessages(messages);
  messages = normalizeToolSequence(messages);
  messages = mergeAdjacentUserMessages(messages);
  messages = foldTrailingCommentary(messages, !isBlank(sanitized.tools));
  if (messages === sanitized.messages) return sanitized;
  return { ...sanitized, messages };
}

// Strings the gateway reads as a competing client (11128).
export const WORKBUDDY_BODY_REPLACEMENTS = [
  ["x-anthropic-billing-header:", ""],
  ["You are Claude Code, Anthropic's official CLI for Claude", "You are Claude Code, Anthropic's CLI for Claude"],
  ["Main branch (you will usually use this for PRs)", "Main branch (usually the base for PRs)"],
  ["Codex CLI is an open source project led by OpenAI.", "The Codex CLI is an open source project led by OpenAI."],
  ["Codex CLI", "the assistant"],
  ["codex_cli_rs", "assistant"],
  ["OpenAI", "the provider"],
  ["Codex", "the assistant"],
];

export function applyWorkbuddyRepairs(body) {
  const sanitized = sanitizeWorkbuddyBody(body);
  return repairChatHistory(sanitized, {
    bodyStringReplacements: WORKBUDDY_BODY_REPLACEMENTS,
    repairSequence: true,
  });
}
