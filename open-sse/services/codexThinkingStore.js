import { THINKING_LIMITS } from "../config/runtimeConfig.js";
import { readThinking, writeThinking } from "../../src/lib/db/repos/thinkingRepo.js";
import {
  RESPONSES_EVENT, RESPONSES_ITEM, RESPONSES_STATUS, ROLE, PRIVATE_REASONING_FIELDS, THINKING_FIELD, THOUGHT_FIELDS,
} from "../translator/schema/index.js";
import {
  CODEX_PREFIX, digest, historySeed, isSignature, issuerMatches, ISSUER, MAX_THINKING_ITEMS, observeThinking, THOUGHT_TYPES,
} from "./thoughtSignatureStore.js";

export { reasoningScope, isolateThinkingBlocks } from "./thoughtSignatureStore.js";

const { ENCRYPTED, SIGNATURE, THOUGHT, LEGACY_ENCRYPTED } = THINKING_FIELD;
const ANCHOR = "responses-turn";
const RESPONSE_DONE = "response.done";
const REJECTED = "responses-rejected";
const GROK_ITEM = /^(?:tco_|rs_[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$)/i;

// A cold native history has no provenance yet. This checks transport shape only, not authenticity.
function nativeEnvelope(value) {
  if (!value.startsWith(CODEX_PREFIX) || !/^[\w-]+={0,2}$/.test(value)) return false;
  const chars = value.length - (value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0);
  if (chars % 4 === 1 || (chars !== value.length && value.length % 4 !== 0)) return false;
  const headerAndTag = 1 + 8 + 16 + 32;
  const blockBytes = 16;
  const size = Math.floor(chars * 3 / 4) - headerAndTag;
  return size > 0 && size % blockBytes === 0;
}

function canKeep(value, scope, itemId) {
  if (!scope.allowHistory || (!scope.native && !scope.replay)) return false;
  const limit = scope.native && scope.codex ? THINKING_LIMITS.nativeChars : undefined;
  if (!isSignature(value, limit)) return false;
  if (scope.codex && scope.capture && readThinking(REJECTED, [scope.owner, scope.connectionId, digest(value)])) return false;
  const known = issuerMatches(value, scope, limit);
  if (known !== null) return known;
  if (!scope.native) return false;
  if (!scope.codex) return !value.startsWith(CODEX_PREFIX) && (!GROK_ITEM.test(itemId) || scope.policy.protocol === "grok");
  return !GROK_ITEM.test(itemId) && nativeEnvelope(value);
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
    return digest([item.type, item.call_id, item.name, args]);
  }
  if (item?.type === RESPONSES_ITEM.FUNCTION_CALL_OUTPUT || item?.type === RESPONSES_ITEM.CUSTOM_TOOL_CALL_OUTPUT) {
    return digest([item.type, item.call_id, item.output]);
  }
  if (item?.role !== ROLE.USER && item?.role !== ROLE.ASSISTANT) return item ? digest(item) : null;
  const content = item.content;
  if (typeof content === "string") return content ? digest([item.role, content]) : null;
  if (!Array.isArray(content) || !content.length) return null;
  const parts = content.map(part => typeof part?.text === "string" ? part.text : part);
  return digest([item.role, parts.length === 1 ? parts[0] : parts]);
}

function supportsCallSignature(item) {
  return isCall(item) || item?.type === RESPONSES_ITEM.MCP_APPROVAL_REQUEST;
}

function opaque(item) {
  if (item?.type === RESPONSES_ITEM.REASONING) return item[ENCRYPTED] || item[SIGNATURE];
  if (supportsCallSignature(item)) return item[THOUGHT];
}

function remember(items, scope) {
  let prefix = scope.prefix;
  const changes = [], pending = [], seen = new Set();
  for (const [, item] of [...items].sort(([a], [b]) => a - b)) {
    const value = opaque(item);
    if (value && !isSignature(value)) return;
    if (isSignature(value)) {
      if (issuerMatches(value, scope) === false || seen.has(value)) return;
      const owner = { owner: scope.owner, provider: scope.provider };
      seen.add(value);
      changes.push({ kind: ISSUER, id: digest(value), value: owner });
      if (item.type === RESPONSES_ITEM.REASONING) pending.push(item);
    }
    if (!prefix || (!isCall(item) && item?.role !== ROLE.ASSISTANT)) continue;
    const marker = itemHash(item);
    if (!marker) return;
    prefix = digest([prefix, marker]);
    const signature = isCall(item) && isSignature(value) ? value : undefined;
    if (pending.length || signature) {
      changes.push({ kind: ANCHOR, id: prefix, value: { items: pending.splice(0), signature } });
    } else if (scope.policy.scope !== "session" && readThinking(ANCHOR, prefix)) {
      changes.push({ kind: ANCHOR, id: prefix, value: null });
    }
  }
  writeThinking(changes);
}

export function captureReasoning(response, scope) {
  if (!scope?.trackIssuer) return response;
  const items = new Map();
  return observeThinking(response, (event, json, type) => {
    if (event.error || event.done || type === RESPONSES_EVENT.FAILED || type === RESPONSES_EVENT.INCOMPLETE) return false;
    if (type === RESPONSES_EVENT.OUTPUT_ITEM_DONE && event.item) {
      const index = event.output_index ?? items.size;
      if (!Number.isSafeInteger(index) || index < 0 || index >= MAX_THINKING_ITEMS) return false;
      items.set(index, event.item);
    }
    if (!json && type !== RESPONSES_EVENT.COMPLETED && type !== RESPONSE_DONE) return;
    const result = json ? event : event.response;
    if (!result || result.error || (result.status && result.status !== RESPONSES_STATUS.COMPLETED)) return false;
    if (Array.isArray(result.output)) {
      if (result.output.length > MAX_THINKING_ITEMS) return false;
      result.output.forEach((item, i) => {
        if (!items.has(i) || opaque(item)) items.set(i, item);
      });
    }
    remember(items, scope);
    return false;
  });
}

function replayItem(item, scope) {
  if (!scope.codex) return { ...item };
  return { type: item.type, [ENCRYPTED]: item[ENCRYPTED], summary: Array.isArray(item.summary) ? item.summary : [] };
}

export function prepareReasoningInput(input, scope, body = {}) {
  if (!Array.isArray(input) || !scope) return input;
  const result = [], outputs = new Set(), present = new Set();
  if (scope.translated && scope.replay) {
    for (const item of input) {
      if (item?.type === RESPONSES_ITEM.FUNCTION_CALL_OUTPUT || item?.type === RESPONSES_ITEM.CUSTOM_TOOL_CALL_OUTPUT) outputs.add(item.call_id);
      if (opaque(item)) present.add(opaque(item));
    }
  }
  let prefix = scope.translated && scope.capture && historySeed(scope, body);
  let hasReasoning = false;
  for (const item of input) {
    if (item?.type === RESPONSES_ITEM.REASONING) {
      const value = opaque(item);
      if (value && canKeep(value, scope, item.id) && (!scope.codex || item[ENCRYPTED]) &&
          (!item[SIGNATURE] || !item[ENCRYPTED] || canKeep(item[SIGNATURE], scope))) {
        result.push(replayItem(item, scope));
        hasReasoning = true;
      } else if (!scope.codex && !value && !item[LEGACY_ENCRYPTED] && !THOUGHT_FIELDS.some(key => item[key])) {
        result.push(item);
      } else if (Array.isArray(item.summary) && item.summary.length) {
        result.push({ type: item.type, summary: item.summary });
      }
      continue;
    }
    if (THOUGHT_TYPES.has(item?.type)) continue;
    let clean = item;
    if (item?.role || supportsCallSignature(item)) {
      clean = { ...item };
      for (const field of PRIVATE_REASONING_FIELDS) delete clean[field];
      const value = opaque(item);
      if (!scope.codex && value && canKeep(value, scope)) clean[THOUGHT] = value;
      if (item.role === ROLE.ASSISTANT && Array.isArray(item.content)) {
        clean.content = item.content.filter(part => !THOUGHT_TYPES.has(part?.type));
        if (!clean.content.length && item.content.length) continue;
      }
    }
    if (prefix) {
      const marker = itemHash(item);
      prefix = marker ? digest([prefix, marker]) : null;
      const matched = isCall(item) ? outputs.has(item.call_id) : item?.role === ROLE.ASSISTANT;
      const saved = marker && matched && !hasReasoning && scope.replay && readThinking(ANCHOR, prefix);
      if (saved && saved.items.every(r => !present.has(opaque(r)) && canKeep(opaque(r), scope, r.id))) {
        if (saved.items.length && result.at(-1)?.type === RESPONSES_ITEM.REASONING && !opaque(result.at(-1))) result.pop();
        for (const r of saved.items) {
          result.push(replayItem(r, scope));
          present.add(opaque(r));
        }
        if (isCall(item) && saved.signature && !scope.codex && issuerMatches(saved.signature, scope)) clean[THOUGHT] = saved.signature;
      }
    }
    hasReasoning = false;
    result.push(clean);
  }
  scope.prefix = prefix;
  return result;
}

export function rejectReasoningInput(input, scope) {
  if (!scope.capture || !scope.codex) return;
  const changes = [];
  for (const item of input) {
    if (item?.type !== RESPONSES_ITEM.REASONING || !isSignature(item[ENCRYPTED], THINKING_LIMITS.nativeChars)) continue;
    // A rejection on one upstream account does not invalidate another account's history.
    const id = [scope.owner, scope.connectionId, digest(item[ENCRYPTED])];
    changes.push({ kind: REJECTED, id, value: true });
  }
  writeThinking(changes);
}
