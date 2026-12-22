/**
 * Bound how many times one client request may hit Antigravity's 429 wall.
 *
 * Cloud Code answers some requests with `429 Resource has been exhausted (e.g. check
 * quota)` — no retry hint, no reason — whatever the account's quota: the refusal follows
 * the request content (observed for requests whose system prompt carried a third-party
 * agent identity line). The executor, the retry config and the client's own SDK retry can
 * multiply that single refusal into dozens of upstream calls, which is exactly the pattern
 * that gets an account flagged.
 *
 * Two guards live here:
 * - a per-request budget of upstream 429s across ALL hosts (default 2: the call plus one
 *   retry), after which the 429 goes back to the caller;
 * - a short-lived, in-memory record of request bodies that spent that budget: an identical
 *   re-send is answered locally (429, zero upstream calls) until the block expires. The
 *   block follows the upstream retry hint when there is one; without a hint it starts at
 *   2 min and doubles on each repeat, up to 30 min.
 */

import crypto from "crypto";

export const ANTIGRAVITY_429_ATTEMPTS_DEFAULT = 2;
const ANTIGRAVITY_429_ATTEMPTS_MAX = 12;
export const REFUSAL_BLOCK_BASE_MS = 2 * 60 * 1000;
export const REFUSAL_BLOCK_MAX_MS = 30 * 60 * 1000;
// A repeat within this window after the previous block ended escalates the next block.
const REFUSAL_STRIKE_WINDOW_MS = 60 * 60 * 1000;
const REFUSAL_MEMORY_MAX_ENTRIES = 500;

export const ANTIGRAVITY_REFUSAL_REPLAY_MARKER = "9router is not resending it to Antigravity";

/** `ANTIGRAVITY_MAX_429_ATTEMPTS`: upstream 429s tolerated per request (1..12, default 2). */
export function getAntigravity429AttemptBudget(env = process.env) {
  const raw = Number.parseInt(String(env.ANTIGRAVITY_MAX_429_ATTEMPTS ?? ""), 10);
  if (!Number.isFinite(raw) || raw < 1) return ANTIGRAVITY_429_ATTEMPTS_DEFAULT;
  return Math.min(raw, ANTIGRAVITY_429_ATTEMPTS_MAX);
}

// Per-request counter keyed by the request body object, which the base executor threads
// through every host attempt of one execute() call. A WeakMap keeps it garbage-collected
// with the request and never shared between concurrent requests.
const requestBudgets = new WeakMap();

/** Budget state for one request body; created lazily on first 429. */
export function getAntigravity429RequestBudget(body) {
  if (!body || typeof body !== "object") {
    return { max: getAntigravity429AttemptBudget(), count: 0 };
  }
  let budget = requestBudgets.get(body);
  if (!budget) {
    budget = { max: getAntigravity429AttemptBudget(), count: 0 };
    requestBudgets.set(body, budget);
  }
  return budget;
}

const refusals = new Map();

/**
 * Stable key for "the same request to the same account": connection + target model +
 * request content. Per-call ids (requestId, sessionId, project) are left out so a client
 * retry of the same body maps to the same key.
 */
export function fingerprintAntigravityRequest(accountId, envelope) {
  if (!envelope || typeof envelope !== "object") return null;
  const request = envelope.request && typeof envelope.request === "object" ? envelope.request : {};
  const material = JSON.stringify([
    accountId || null,
    envelope.model ?? null,
    request.systemInstruction ?? null,
    request.contents ?? null,
    request.tools ?? null,
    request.toolConfig ?? null,
    request.generationConfig ?? null
  ]);
  return crypto.createHash("sha256").update(material).digest("hex");
}

function pruneRefusals(now) {
  for (const [key, entry] of refusals) {
    if (entry.blockedUntil + REFUSAL_STRIKE_WINDOW_MS < now) refusals.delete(key);
  }
  while (refusals.size > REFUSAL_MEMORY_MAX_ENTRIES) {
    const oldestKey = refusals.keys().next().value;
    if (oldestKey === undefined) break;
    refusals.delete(oldestKey);
  }
}

/**
 * Record that `key` spent its 429 budget. `upstreamHintMs` is the retry delay Google
 * stated (Retry-After header or "resets in" text), if any.
 */
export function rememberAntigravity429Refusal(key, upstreamHintMs, now = Date.now()) {
  if (!key) return null;
  const previous = refusals.get(key);
  const strikes = previous && previous.blockedUntil + REFUSAL_STRIKE_WINDOW_MS >= now
    ? previous.strikes + 1
    : 1;
  const blockMs = typeof upstreamHintMs === "number" && Number.isFinite(upstreamHintMs) && upstreamHintMs > 0
    ? Math.min(upstreamHintMs, REFUSAL_BLOCK_MAX_MS)
    : Math.min(REFUSAL_BLOCK_BASE_MS * 2 ** (strikes - 1), REFUSAL_BLOCK_MAX_MS);
  refusals.delete(key); // re-insert so Map order tracks recency for the size cap
  refusals.set(key, { blockedUntil: now + blockMs, strikes });
  pruneRefusals(now);
  return { blockMs, strikes };
}

/** The active block for `key`, or null when the request may go upstream. */
export function getActiveAntigravityRefusal(key, now = Date.now()) {
  if (!key) return null;
  const entry = refusals.get(key);
  if (!entry || entry.blockedUntil <= now) return null;
  return { remainingMs: entry.blockedUntil - now, strikes: entry.strikes };
}

/** Local 429 for a blocked re-send, in the Google error shape the pipeline already parses. */
export function buildAntigravityRefusalReplayResponse(refusal) {
  const seconds = Math.max(1, Math.ceil(refusal.remainingMs / 1000));
  const message = `Antigravity refused this exact request with 429 RESOURCE_EXHAUSTED and ${ANTIGRAVITY_REFUSAL_REPLAY_MARKER} `
    + `for another ${seconds}s (repeat ${refusal.strikes}), to avoid hammering the upstream. If the account still has quota, `
    + `the upstream is refusing the request content itself (for example a third-party agent identity in the system prompt); `
    + `change the request or use another provider.`;
  return new Response(JSON.stringify({ error: { code: 429, message, status: "RESOURCE_EXHAUSTED" } }), {
    status: 429,
    headers: { "Content-Type": "application/json", "Retry-After": String(seconds) }
  });
}

export function isAntigravityRefusalReplay(status, errorMessage) {
  return status === 429 && typeof errorMessage === "string" && errorMessage.includes(ANTIGRAVITY_REFUSAL_REPLAY_MARKER);
}

/** @internal test helper */
export function resetAntigravity429GuardForTests() {
  refusals.clear();
}
