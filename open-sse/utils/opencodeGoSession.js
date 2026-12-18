import crypto from "crypto";
import { resolveSessionId } from "./sessionManager.js";

const OPENCODE_SESSION_HEADER = "x-opencode-session";
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_SESSIONS = 5000;
const opaqueSessions = new Map();

function headerValue(headers, name) {
  if (!headers || typeof headers !== "object") return null;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== name) continue;
    const normalized = typeof value === "string" ? value.trim() : "";
    return normalized || null;
  }
  return null;
}

export function createOpenCodeGoSessionId() {
  return crypto.randomUUID();
}

export function resolveOpenCodeGoSessionId({ headers, body, connectionId } = {}) {
  // A downstream UUID is already opaque and conversation-owned, so it can
  // survive a router restart without any server-side persistence.
  const downstream = headerValue(headers, OPENCODE_SESSION_HEADER);
  if (downstream && UUID_V4_RE.test(downstream)) return downstream;

  // Other client session identifiers are correlation keys only. Never expose
  // them upstream: map each logical conversation to an independent random UUID.
  const logicalSessionId = resolveSessionId({
    headers,
    body,
    connectionId,
    scope: "opencode-go",
  });
  const existing = opaqueSessions.get(logicalSessionId);
  if (existing) {
    opaqueSessions.delete(logicalSessionId);
    opaqueSessions.set(logicalSessionId, existing);
    return existing;
  }

  if (opaqueSessions.size >= MAX_SESSIONS) {
    opaqueSessions.delete(opaqueSessions.keys().next().value);
  }
  const sessionId = createOpenCodeGoSessionId();
  opaqueSessions.set(logicalSessionId, sessionId);
  return sessionId;
}

export function clearOpenCodeGoSessionStore() {
  opaqueSessions.clear();
}

