// Per-connection circuit breaker.
//
// HEALTHY  -> the connection may be picked.
// COOLDOWN -> it failed recently; skip it until the backoff window ends.
// EXHAUSTED-> it failed MAX_FAILURES_BEFORE_EXHAUSTED times in a row; it only
//             comes back through a canary attempt after a long quiet period, so
//             a dead account cannot soak up one request per backoff window.
//
// Backoff grows linearly with consecutive failures (45s, 90s, 135s, 180s cap),
// and every trip is mirrored into cooldownRegistry so the dashboard has exactly
// one source of truth for "why is this account resting".

import { registerCooldown, clearCooldown } from "./cooldownRegistry.js";
import * as log from "@/sse/utils/logger.js";

export const CIRCUIT_STATES = {
  HEALTHY: "healthy",
  COOLDOWN: "cooldown",
  EXHAUSTED: "exhausted",
};

export const DEFAULT_COOLDOWN_MS = 45_000;
export const MAX_FAILURES_BEFORE_EXHAUSTED = 5;
const EXHAUSTED_RECOVERY_MS = 10 * 60_000;

/** connectionId -> { state, failures, openedAt, until, lastError, provider, model } */
const breakerState = new Map();

const FAILURE_STATUSES = new Set([401, 402, 403, 408, 429, 500, 502, 503, 504]);

export function supportsCircuitBreaker(connectionId) {
  return Boolean(connectionId) && connectionId !== "noauth";
}

/**
 * Record a failure and open the breaker. Returns the new state entry, or null
 * when the connection is exempt (virtual/noAuth) or the status is not fatal.
 */
export function tripCircuitBreaker(connectionId, { status = 429, error = null, provider = null, model = null } = {}) {
  if (!supportsCircuitBreaker(connectionId)) return null;
  const numericStatus = Number(status) || 429;
  if (!FAILURE_STATUSES.has(numericStatus) && numericStatus !== 0) return null;

  const prev = breakerState.get(connectionId) || { failures: 0 };
  const failures = (prev.failures || 0) + 1;
  const now = Date.now();

  let state = CIRCUIT_STATES.COOLDOWN;
  let until;
  if (failures >= MAX_FAILURES_BEFORE_EXHAUSTED || numericStatus === 401 || numericStatus === 402 || numericStatus === 403) {
    state = CIRCUIT_STATES.EXHAUSTED;
    until = now + EXHAUSTED_RECOVERY_MS;
  } else {
    until = now + DEFAULT_COOLDOWN_MS * Math.min(failures, 4);
  }

  const entry = {
    connectionId,
    state,
    failures,
    openedAt: prev.openedAt || now,
    until,
    lastError: typeof error === "string" ? error.slice(0, 300) : error?.message?.slice?.(0, 300) || null,
    provider,
    model,
    updatedAt: now,
  };
  breakerState.set(connectionId, entry);

  registerCooldown(connectionId, {
    untilMs: until - now,
    reason: `${state}:${numericStatus}`,
    status: numericStatus,
    provider,
    model,
  });

  log.warn("CIRCUIT", `connection ${connectionId} -> ${state} (${numericStatus}) for ${Math.round((until - now) / 1000)}s`);
  return entry;
}

/**
 * True while the connection must be skipped. EXHAUSTED entries become usable
 * again once their recovery window passes (single canary, then re-trip or reset).
 */
export function isCircuitBreakerOpen(connectionId) {
  if (!supportsCircuitBreaker(connectionId)) return false;
  const entry = breakerState.get(connectionId);
  if (!entry) return false;
  const now = Date.now();
  if (entry.until && entry.until > now) return true;

  // Window elapsed: allow one probe. A failure re-trips immediately (failures
  // stays high), a success clears the breaker in recordCircuitSuccess.
  if (entry.state !== CIRCUIT_STATES.HEALTHY) {
    entry.state = CIRCUIT_STATES.COOLDOWN;
    entry.until = now + DEFAULT_COOLDOWN_MS;
    registerCooldown(connectionId, { untilMs: DEFAULT_COOLDOWN_MS, reason: "canary", status: entry.status || 429 });
    return false;
  }
  return false;
}

export function recordCircuitSuccess(connectionId) {
  if (!supportsCircuitBreaker(connectionId)) return;
  if (!breakerState.has(connectionId)) return;
  breakerState.delete(connectionId);
  clearCooldown(connectionId);
}

export function getCircuitState(connectionId) {
  if (!supportsCircuitBreaker(connectionId)) return CIRCUIT_STATES.HEALTHY;
  const entry = breakerState.get(connectionId);
  if (!entry) return CIRCUIT_STATES.HEALTHY;
  if (entry.until && entry.until <= Date.now()) return CIRCUIT_STATES.HEALTHY;
  return entry.state;
}

export function getCircuitSnapshot() {
  const now = Date.now();
  const open = [];
  for (const entry of breakerState.values()) {
    if (entry.until && entry.until > now) {
      open.push({ ...entry, remainingMs: entry.until - now });
    }
  }
  return {
    tracked: breakerState.size,
    open: open.sort((a, b) => a.until - b.until),
  };
}

export function resetCircuits() {
  const count = breakerState.size;
  breakerState.clear();
  return count;
}

export default {
  CIRCUIT_STATES,
  tripCircuitBreaker,
  isCircuitBreakerOpen,
  recordCircuitSuccess,
  getCircuitState,
  getCircuitSnapshot,
  resetCircuits,
};
