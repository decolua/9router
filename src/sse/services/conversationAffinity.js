// Conversation affinity: keep a conversation on the same upstream connection so
// the provider's prompt cache keeps hitting.
//
// An account picked at random per request throws away that cache on every turn.
// The map keyed `${providerId}|${conversationKey}` remembers which connection
// served the conversation last, with a TTL: a conversation idle for longer than
// the provider's cache window gains nothing from the old choice.
//
// State is mirrored to DATA_DIR/affinity.json so a restart does not re-shuffle
// every live conversation. Saves are debounced; a lost write costs one cache miss.

import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "@/lib/dataDir";

const TTL_MS = 45 * 60 * 1000; // longer than typical prompt-cache windows
const MAX_ENTRIES = 2000;
const SAVE_DEBOUNCE_MS = 2000;
const STATE_FILE = path.join(DATA_DIR, "affinity-state.json");

/** key -> { connectionId, providerId, conversationKey, lastSeenAt, hits } */
const affinity = new Map();
let hydrated = false;
let saveTimer = null;

function loadFromDisk() {
  try {
    if (!fs.existsSync(STATE_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    const now = Date.now();
    for (const [key, entry] of Object.entries(raw || {})) {
      if (!entry || typeof entry !== "object") continue;
      if (now - Number(entry.lastSeenAt || 0) > TTL_MS) continue;
      affinity.set(key, entry);
    }
  } catch {
    // A corrupt state file is not worth a crash: start empty.
  }
}

function persistNow() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const obj = {};
    const now = Date.now();
    for (const [key, entry] of affinity.entries()) {
      if (now - Number(entry.lastSeenAt || 0) > TTL_MS) continue;
      obj[key] = entry;
    }
    fs.writeFileSync(STATE_FILE, JSON.stringify(obj), { mode: 0o600 });
  } catch {
    // best effort
  }
}

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    persistNow();
  }, SAVE_DEBOUNCE_MS);
  saveTimer.unref?.();
}

function normalize(value) {
  return String(value || "").trim().toLowerCase();
}

function cacheKey(providerId, conversationKey) {
  return `${normalize(providerId)}|${normalize(conversationKey)}`;
}

function evictIfNeeded() {
  if (affinity.size <= MAX_ENTRIES) return;
  const now = Date.now();
  for (const [key, entry] of affinity.entries()) {
    if (now - Number(entry.lastSeenAt || 0) > TTL_MS) affinity.delete(key);
  }
  if (affinity.size <= MAX_ENTRIES) return;
  const oldest = [...affinity.entries()]
    .sort((a, b) => Number(a[1].lastSeenAt || 0) - Number(b[1].lastSeenAt || 0))
    .slice(0, affinity.size - MAX_ENTRIES);
  for (const [key] of oldest) affinity.delete(key);
}

export async function hydrateAffinity() {
  if (hydrated) return;
  hydrated = true;
  loadFromDisk();
}

/**
 * Stable per-conversation key. Prefers the client-supplied conversation id
 * (x-conversation-id / session header), then falls back to a hash of the
 * opening system prompt + first user turn, which is stable across turns even
 * when the client sends no id at all.
 */
export function deriveConversationKey(body, headers) {
  const headerKeys = [
    "x-conversation-id",
    "x-session-id",
    "x-chat-id",
    "conversation-id",
  ];
  for (const name of headerKeys) {
    const value = headers?.get?.(name);
    if (value && String(value).trim()) return `h:${String(value).trim()}`;
  }
  if (body?.conversation_id) return `h:${body.conversation_id}`;
  if (body?.metadata?.conversation_id) return `h:${body.metadata.conversation_id}`;

  const messages = Array.isArray(body?.messages) ? body.messages : [];
  if (!messages.length) return null;
  const seedParts = [];
  const system = body?.system;
  if (typeof system === "string") seedParts.push(system.slice(0, 512));
  for (const msg of messages.slice(0, 3)) {
    const text = typeof msg?.content === "string"
      ? msg.content
      : Array.isArray(msg?.content)
        ? msg.content.map((part) => (typeof part === "string" ? part : part?.text || "")).join(" ")
        : "";
    seedParts.push(`${msg?.role || ""}:${text.slice(0, 512)}`);
  }
  const seed = seedParts.join("\n");
  if (!seed.trim()) return null;
  let hash = 5381;
  for (let i = 0; i < seed.length; i++) hash = ((hash * 33) ^ seed.charCodeAt(i)) >>> 0;
  return `s:${hash.toString(36)}`;
}

/** Connection that served this conversation last, or null. */
export function getAffinityConnectionId(providerId, conversationKey) {
  if (!providerId || !conversationKey) return null;
  const key = cacheKey(providerId, conversationKey);
  const entry = affinity.get(key);
  if (!entry) return null;
  if (Date.now() - Number(entry.lastSeenAt || 0) > TTL_MS) {
    affinity.delete(key);
    scheduleSave();
    return null;
  }
  return entry.connectionId || null;
}

export function setAffinityConnection(providerId, conversationKey, connectionId) {
  if (!providerId || !conversationKey || !connectionId) return;
  const key = cacheKey(providerId, conversationKey);
  const prev = affinity.get(key);
  affinity.set(key, {
    connectionId,
    providerId: normalize(providerId),
    conversationKey: normalize(conversationKey),
    lastSeenAt: Date.now(),
    hits: prev && prev.connectionId === connectionId ? (prev.hits || 0) + 1 : 0,
  });
  evictIfNeeded();
  scheduleSave();
}

/** Refresh recency without changing the pinned connection. */
export function touchAffinity(providerId, conversationKey, connectionId) {
  if (!providerId || !conversationKey) return;
  const key = cacheKey(providerId, conversationKey);
  const entry = affinity.get(key);
  if (!entry) return setAffinityConnection(providerId, conversationKey, connectionId);
  entry.lastSeenAt = Date.now();
  scheduleSave();
}

/** Drop the pin (connection failed / busy / banned). */
export function clearAffinity(providerId, conversationKey) {
  if (!providerId) return false;
  if (!conversationKey) {
    let removed = 0;
    for (const [key, entry] of affinity.entries()) {
      if (entry.providerId === normalize(providerId)) {
        affinity.delete(key);
        removed++;
      }
    }
    if (removed) scheduleSave();
    return removed > 0;
  }
  const removed = affinity.delete(cacheKey(providerId, conversationKey));
  if (removed) scheduleSave();
  return removed;
}

export function getAffinityStats() {
  const now = Date.now();
  let live = 0;
  let hits = 0;
  for (const entry of affinity.values()) {
    if (now - Number(entry.lastSeenAt || 0) <= TTL_MS) {
      live++;
      hits += Number(entry.hits || 0);
    }
  }
  return { entries: live, cachedHits: hits, maxEntries: MAX_ENTRIES, ttlMs: TTL_MS };
}

export function resetAffinity() {
  affinity.clear();
  saveTimer = null;
  persistNow();
  return getAffinityStats();
}

export default {
  hydrateAffinity,
  deriveConversationKey,
  getAffinityConnectionId,
  setAffinityConnection,
  touchAffinity,
  clearAffinity,
  getAffinityStats,
  resetAffinity,
};
