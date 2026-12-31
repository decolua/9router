// Logger utility for cloud

import { AsyncLocalStorage } from "node:async_hooks";

const LOG_LEVELS = {
  DEBUG: 0,
  INFO: 1,
  WARN: 2,
  ERROR: 3
};

const LEVEL = LOG_LEVELS[process.env.LOG_LEVEL?.toUpperCase?.()] ?? LOG_LEVELS.INFO;

// Per-request correlation ID (#6305): concurrent requests interleave their log
// lines, and the 8 rotating color dots above cannot tell them apart. Every log
// emitter below prefixes the ID set on this AsyncLocalStorage, so lines from the
// same request stay greppable across CHAT/COMBO/FALLBACK/TOKEN paths.
const requestIdStorage = new AsyncLocalStorage();

/** Run `fn` with every log line it emits (sync or awaited) prefixed by `[id]`. */
export function withRequestId(requestId, fn) {
  return requestIdStorage.run(requestId, fn);
}

/** The request ID active for the current async context, or null outside a request. */
export function getRequestId() {
  return requestIdStorage.getStore() ?? null;
}

// Short prefix for one log line: `[a1b2c3d4] ` or "" outside a request.
function requestIdPrefix() {
  const id = requestIdStorage.getStore();
  return id ? `[${id}] ` : "";
}

function formatTime() {
  return new Date().toLocaleTimeString("en-US", { hour12: false });
}

// Colored-dot tags to correlate request lines by session (same session → same color)
const REQ_TAGS = ["🟢", "🔵", "🟣", "🟡", "🟠", "🔴", "⚪", "🟤"];
let tagCursor = 0;

// Allocate next rotating tag (fallback when no session seed available)
export function nextTag() {
  const tag = REQ_TAGS[tagCursor % REQ_TAGS.length];
  tagCursor++;
  return tag;
}

// Stable tag derived from a session/connection seed: same seed always maps to the same color
export function tagForSession(seed) {
  if (!seed) return nextTag();
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) | 0;
  return REQ_TAGS[Math.abs(h) % REQ_TAGS.length];
}

// Print one correlated line: [time] [request-id] tag symbol message
export function line(tag, symbol, message) {
  if (LEVEL > LOG_LEVELS.INFO) return;
  console.log(`[${formatTime()}] ${requestIdPrefix()}${tag} ${symbol} ${message}`);
}

// Like line() but always printed regardless of LOG_LEVEL (errors must never be hidden)
export function errorLine(tag, symbol, message) {
  console.error(`[${formatTime()}] ${requestIdPrefix()}${tag} ${symbol} ${message}`);
}

// Format thinking intent for the request line ("high(10k)" / "off" / "auto")
export function fmtThink(intent) {
  if (!intent || !intent.mode) return null;
  if (intent.mode === "none") return "off";
  if (intent.mode === "auto") return "auto";
  if (intent.mode === "budget") {
    const k = intent.budget >= 1000 ? `${Math.round(intent.budget / 1000)}k` : `${intent.budget}`;
    return k;
  }
  if (intent.mode === "level") return intent.level;
  return null;
}

function formatData(data) {
  if (!data) return "";
  if (typeof data === "string") return data;
  try {
    return JSON.stringify(data);
  } catch {
    return String(data);
  }
}

export function debug(tag, message, data) {
  if (LEVEL <= LOG_LEVELS.DEBUG) {
    const dataStr = data ? ` ${formatData(data)}` : "";
    console.debug(`[${formatTime()}] ${requestIdPrefix()}🔍 [${tag}] ${message}${dataStr}`);
  }
}

export function info(tag, message, data) {
  if (LEVEL <= LOG_LEVELS.INFO) {
    const dataStr = data ? ` ${formatData(data)}` : "";
    console.log(`[${formatTime()}] ${requestIdPrefix()}ℹ️  [${tag}] ${message}${dataStr}`);
  }
}

const paint = (code, stream) => {
  const useColor = !process.env.NO_COLOR && Boolean(stream?.isTTY);
  return (text) => (useColor ? `\x1b[${code}m${text}\x1b[0m` : text);
};
const yellow = paint("33", process.stderr);
const red = paint("31", process.stderr);
const cyan = paint("36", process.stdout);

export function warn(tag, message, data) {
  if (LEVEL <= LOG_LEVELS.WARN) {
    const dataStr = data ? ` ${formatData(data)}` : "";
    console.warn(yellow(`[${formatTime()}] ${requestIdPrefix()}⚠️  [${tag}] ${message}${dataStr}`));
  }
}

export function error(tag, message, data) {
  if (LEVEL <= LOG_LEVELS.ERROR) {
    const dataStr = data ? ` ${formatData(data)}` : "";
    console.error(red(`[${formatTime()}] ${requestIdPrefix()}❌ [${tag}] ${message}${dataStr}`));
  }
}

export function request(method, path, extra) {
  const dataStr = extra ? ` ${formatData(extra)}` : "";
  console.log(cyan(`[${formatTime()}] ${requestIdPrefix()}📥 ${method} ${path}${dataStr}`));
}

export function response(status, duration, extra) {
  const icon = status < 400 ? "📤" : "💥";
  const dataStr = extra ? ` ${formatData(extra)}` : "";
  console.log(`[${formatTime()}] ${requestIdPrefix()}${icon} ${status} (${duration}ms)${dataStr}`);
}

export function stream(event, data) {
  const dataStr = data ? ` ${formatData(data)}` : "";
  console.log(`[${formatTime()}] ${requestIdPrefix()}🌊 [STREAM] ${event}${dataStr}`);
}

// Mask sensitive data
export function maskKey(key) {
  if (!key || key.length < 8) return "***";
  return `${key.slice(0, 4)}...${key.slice(-4)}`;
}
