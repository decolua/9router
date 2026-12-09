/**
 * Antigravity quota cache — persisted per account, refreshed on demand.
 * Used by auth.js pre-filter to skip accounts with exhausted model quota.
 * Also triggered by 409/429 error handler to sync exact resetAt from upstream.
 */

import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { getAntigravityUsage } from "open-sse/services/usage/google.js";
import * as log from "../utils/logger.js";
import { updateProviderConnection } from "@/lib/localDb";

// Next may include this service in several route bundles. Share process state
// so a dashboard read and a chat error cannot overwrite each other's blocks.
const state = globalThis.__nineRouterQuotaState ??= {
  quotas: new Map(), lastRefresh: new Map(), inflight: new Map(),
  complete: new Set(), updated: new Map(), strikes: new Map(), blocks: new Map(),
};
// In-memory cache: connectionId → { [modelId]: { remainingPercentage, resetAt } }
const quotaCache = state.quotas;
// Track last refresh per connection to avoid hammering
const lastRefreshAt = state.lastRefresh;
// In-flight refresh promises — dedup concurrent 409/429 bursts
const inflightRefresh = state.inflight;
const completeSnapshots = state.complete;

const MIN_REFRESH_INTERVAL_MS = 30_000; // 30s between refreshes per connection
export const LOW_QUOTA_PERCENTAGE = 5;

// Stored separately from health/modelLock fields: a successful OAuth refresh
// must not erase a quota deadline. Restore without an upstream request.
export function restoreAntigravityQuota(connection) {
  const snapshot = connection?.antigravityQuota;
  if (!snapshot?.quotas) return;
  const checkedAt = Number(snapshot.checkedAt) || 0;
  if (!quotaCache.has(connection.id) || checkedAt > (state.updated.get(connection.id) || 0)) {
    quotaCache.set(connection.id, snapshot.quotas);
    lastRefreshAt.set(connection.id, checkedAt);
    state.updated.set(connection.id, checkedAt);
    if (snapshot.complete) completeSnapshots.add(connection.id);
    else completeSnapshots.delete(connection.id);
  }
}

export async function rememberAntigravityQuota(connectionId, quotas, { complete = false } = {}) {
  const now = Date.now();
  const merged = { ...quotas };
  // Another model's successful quota read must not shorten a known block.
  for (const [model, previous] of Object.entries(quotaCache.get(connectionId) || {})) {
    if (previous?.remainingPercentage <= 0 && Date.parse(previous.resetAt) > now
        && !(merged[model]?.remainingPercentage <= 0 && Date.parse(merged[model]?.resetAt) >= Date.parse(previous.resetAt))) {
      merged[model] = previous;
    }
  }
  quotaCache.set(connectionId, applyActiveStrikeBlocks(connectionId, merged));
  state.updated.set(connectionId, now);
  if (complete) completeSnapshots.add(connectionId);
  try {
    await updateProviderConnection(connectionId, {
      antigravityQuota: { checkedAt: now, quotas: merged, complete: completeSnapshots.has(connectionId) },
    });
  } catch (error) {
    log.warn("AG_QUOTA", `Could not persist quota deadline: ${error.message}`);
  }
  return merged;
}

export function getDeferredAntigravityUsage(connection) {
  restoreAntigravityQuota(connection);
  const quotas = quotaCache.get(connection.id);
  if (!completeSnapshots.has(connection.id)) return null;
  const buckets = Object.values(quotas || {}).filter(q => Number.isFinite(q?.remainingPercentage));
  // Only defer an entire account's usage read when every known bucket is low.
  // Healthy independent model families must remain observable.
  if (!buckets.length || !buckets.every(q => q.remainingPercentage <= LOW_QUOTA_PERCENTAGE && Date.parse(q.resetAt) > Date.now())) return null;
  return { quotas, cached: true, nextRefreshAt: new Date(Math.min(...buckets.map(q => Date.parse(q.resetAt)))).toISOString() };
}

// Strike-based circuit breaker (#3681): Google's quota API can report remaining
// quota while generation endpoints keep returning 429 (sprint/weekly dual-pool
// mismatch). After STRIKE_THRESHOLD 429s within the window for the same
// connection+model, treat the optimistic quota reading as untrusted and
// cache-block that pair instead of retry-storming upstream.
const STRIKE_WINDOW_MS = 60_000; // strikes older than this reset the count
const STRIKE_THRESHOLD = 3;
const STRIKE_BLOCK_MS = 15 * 60_000;
const strikeCounts = state.strikes; // "connectionId|model" → { count, windowStart (anchored at first strike) }
const strikeBlocks = state.blocks; // "connectionId|model" → blockedUntil ms

/**
 * Re-apply active strike blocks onto a fresh quotas snapshot so the auth
 * pre-filter (which reads this cache) keeps skipping the blocked pair across
 * requests until the block expires — same channel as the exhausted-0% path.
 */
function applyActiveStrikeBlocks(connectionId, quotas) {
  const now = Date.now();
  for (const [key, until] of strikeBlocks) {
    if (!key.startsWith(`${connectionId}|`)) continue;
    if (until <= now) {
      strikeBlocks.delete(key);
      continue;
    }
    const model = key.slice(connectionId.length + 1);
    if (quotas[model]?.remainingPercentage <= 0 && Date.parse(quotas[model].resetAt) > until) continue;
    quotas[model] = {
      remainingPercentage: 0,
      resetAt: new Date(until).toISOString(),
    };
  }
  return quotas;
}

/**
 * Get model family for Antigravity models ("claude_gpt", "gemini_argon", or "gemini").
 */
export function getAntigravityModelFamily(model) {
  if (!model || typeof model !== "string") return null;
  const clean = (model.includes("/") ? model.slice(model.indexOf("/") + 1) : model).toLowerCase();
  if (clean.startsWith("claude-") || clean.startsWith("gpt-") || clean === "claude") {
    return "claude_gpt";
  }
  if ((clean.startsWith("gemini-") && clean.includes("argon")) || clean === "gemini_argon") {
    return "gemini_argon";
  }
  if ((clean.startsWith("gemini-") && !clean.includes("image")) || clean === "gemini") {
    return "gemini";
  }
  return null;
}

/**
 * Resolve quota info for a given model from the connection quotas map.
 * Checks direct model entry, tier aliases, and shared family summary buckets
 * (session 5h and weekly limits).
 */
export function getAntigravityModelQuota(quotas, model) {
  if (!quotas || typeof quotas !== "object" || !model) return null;

  const cleanModel = typeof model === "string"
    ? (model.includes("/") ? model.slice(model.indexOf("/") + 1) : model).replace(/\([^()]+\)\s*$/, "").trim()
    : "";

  const family = getAntigravityModelFamily(cleanModel);
  const candidates = [];

  // 1. Direct entry in quotas map (e.g. per-model quota if present)
  if (quotas[cleanModel]) {
    candidates.push(quotas[cleanModel]);
  }

  // 2. Direct tier aliases if base model was passed
  if (cleanModel === "gemini-4-carbon" && quotas["gemini-4-carbon-high"]) {
    candidates.push(quotas["gemini-4-carbon-high"]);
  }
  if (cleanModel === "gemini-4-argon" && quotas["gemini-4-argon-high"]) {
    candidates.push(quotas["gemini-4-argon-high"]);
  }
  if (cleanModel === "gemini-4-neon" && quotas["gemini-4-neon-high"]) {
    candidates.push(quotas["gemini-4-neon-high"]);
  }
  if (cleanModel === "gemini-4-hydrogen" && quotas["gemini-4-hydrogen-high"]) {
    candidates.push(quotas["gemini-4-hydrogen-high"]);
  }
  if (cleanModel === "claude-sonnet-5-5" && (quotas["claude-sonnet-5-5-medium"] || quotas["claude-sonnet-5-5-high"])) {
    candidates.push(quotas["claude-sonnet-5-5-medium"] || quotas["claude-sonnet-5-5-high"]);
  }
  if (cleanModel === "claude-opus-5-5" && (quotas["claude-opus-5-5-medium"] || quotas["claude-opus-5-5-high"])) {
    candidates.push(quotas["claude-opus-5-5-medium"] || quotas["claude-opus-5-5-high"]);
  }
  if (cleanModel === "gemini-3.8-flash" && quotas["gemini-3.8-flash-medium"]) {
    candidates.push(quotas["gemini-3.8-flash-medium"]);
  }
  if (cleanModel === "gemini-3.7-flash" && quotas["gemini-3.7-flash-medium"]) {
    candidates.push(quotas["gemini-3.7-flash-medium"]);
  }
  if (cleanModel === "gemini-3.6-flash" && quotas["gemini-3.6-flash-medium"]) {
    candidates.push(quotas["gemini-3.6-flash-medium"]);
  }

  // 3. Shared family summary buckets (5h session & Weekly)
  if (family === "claude_gpt") {
    if (quotas.claude_gpt_session) candidates.push(quotas.claude_gpt_session);
    if (quotas.claude_gpt_weekly) candidates.push(quotas.claude_gpt_weekly);
  } else if (family === "gemini_argon") {
    if (quotas.gemini_argon_session) candidates.push(quotas.gemini_argon_session);
    if (quotas.gemini_argon_weekly) candidates.push(quotas.gemini_argon_weekly);
    // On Ultra plans where Argon shares the main Gemini bucket (no separate argon summary),
    // fall back to the shared Gemini summary buckets.
    if (!quotas.gemini_argon_session && !quotas.gemini_argon_weekly) {
      if (quotas.gemini_session) candidates.push(quotas.gemini_session);
      if (quotas.gemini_weekly) candidates.push(quotas.gemini_weekly);
    }
  } else if (family === "gemini") {
    if (quotas.gemini_session) candidates.push(quotas.gemini_session);
    if (quotas.gemini_weekly) candidates.push(quotas.gemini_weekly);
  }

  if (candidates.length === 0) return null;

  const now = Date.now();
  const exhausted = [];

  for (const c of candidates) {
    if (c && typeof c === "object" && typeof c.remainingPercentage === "number" && c.remainingPercentage <= 0) {
      if (c.resetAt) {
        const resetMs = new Date(c.resetAt).getTime();
        if (resetMs > now) {
          exhausted.push({ ...c, resetMs });
        }
      } else {
        exhausted.push({ ...c, resetMs: 0 });
      }
    }
  }

  // If any bucket is exhausted (0%), the model is exhausted.
  // Use the longest (latest) resetAt so we do not unblock prematurely.
  if (exhausted.length > 0) {
    exhausted.sort((a, b) => b.resetMs - a.resetMs);
    const primary = exhausted[0];
    return {
      used: primary.used ?? 1000,
      total: primary.total ?? 1000,
      remainingPercentage: 0,
      resetAt: primary.resetAt,
      displayName: primary.displayName || cleanModel,
    };
  }

  // If none exhausted, return the most constrained available bucket
  const valid = candidates.filter(c => c && typeof c.remainingPercentage === "number"
    && !(c.resetAt && Date.parse(c.resetAt) <= now));
  if (valid.length === 0) return null;
  valid.sort((a, b) => a.remainingPercentage - b.remainingPercentage);
  return valid[0];
}

/**
 * Clear strike state for a connection|model after a successful request, so
 * "consecutive" strikes means consecutive. Only removes a synthesized cache
 * entry (resetAt == our block deadline); a real upstream 0% reading stays.
 */
export async function clearAntigravityStrikes(connectionId, model) {
  const key = `${connectionId}|${model}`;
  strikeCounts.delete(key);
  const until = strikeBlocks.get(key);
  if (until === undefined) return;
  strikeBlocks.delete(key);
  const cached = quotaCache.get(connectionId);
  const iso = new Date(until).toISOString();
  if (cached?.[model]?.resetAt === iso) {
    delete cached[model];
  }
  const family = getAntigravityModelFamily(model);
  if (family === "claude_gpt" && cached?.claude_gpt_session?.resetAt === iso) {
    delete cached.claude_gpt_session;
  } else if (family === "gemini_argon" && cached?.gemini_argon_session?.resetAt === iso) {
    delete cached.gemini_argon_session;
  } else if (family === "gemini" && cached?.gemini_session?.resetAt === iso) {
    delete cached.gemini_session;
  }
  quotaCache.set(connectionId, cached);
  await rememberAntigravityQuota(connectionId, cached || {});
}

/**
 * Get the quota cache (read-only reference for auth.js pre-filter).
 */
export function getAntigravityQuotaCache() {
  return quotaCache;
}

/**
 * Refresh quota for a single antigravity connection from upstream API.
 * Persists the snapshot. Cache expiry is the upstream model resetAt.
 * @returns {object|null} quotas map or null on failure
 */
export async function refreshAntigravityQuota(connectionId, accessToken, providerSpecificData) {
  const now = Date.now();
  // Coalesce concurrent refreshes before applying the interval gate.
  const inflight = inflightRefresh.get(connectionId);
  if (inflight) return inflight;

  const lastRefresh = lastRefreshAt.get(connectionId) || 0;
  if (now - lastRefresh < MIN_REFRESH_INTERVAL_MS) {
    log.debug("AG_QUOTA", `${connectionId.slice(0, 8)} | skip refresh (${Math.round((now - lastRefresh) / 1000)}s ago)`);
    return quotaCache.get(connectionId) || null;
  }

  // Record every attempt so failed quota calls cannot amplify an upstream 429 burst.
  lastRefreshAt.set(connectionId, now);
  const promise = _doRefresh(connectionId, accessToken, providerSpecificData, now);
  inflightRefresh.set(connectionId, promise);
  try {
    return await promise;
  } finally {
    inflightRefresh.delete(connectionId);
  }
}

async function _doRefresh(connectionId, accessToken, providerSpecificData, now) {
  try {
    const proxyCfg = await resolveConnectionProxyConfig(providerSpecificData || {});
    const proxyOptions = {
      connectionProxyEnabled: proxyCfg.connectionProxyEnabled === true,
      connectionProxyUrl: proxyCfg.connectionProxyUrl || "",
      connectionNoProxy: proxyCfg.connectionNoProxy || "",
      vercelRelayUrl: proxyCfg.vercelRelayUrl || "",
      strictProxy: proxyCfg.strictProxy === true,
    };

    const usage = await getAntigravityUsage(accessToken, providerSpecificData, proxyOptions);
    // 401/403 usage responses can contain an empty quotas object plus message.
    // Preserve known cache instead of replacing it with an upstream error response.
    if (!usage?.quotas || usage.message || usage.error) return quotaCache.get(connectionId) || null;

    // Update in-memory cache. Caller logs CACHE_BLOCK only if requested model is exhausted.
    // Strike blocks are re-asserted after every refresh so an optimistic
    // upstream reading cannot resurrect a pair we just circuit-broke.
    return await rememberAntigravityQuota(connectionId, usage.quotas, { complete: true });
  } catch (e) {
    log.warn("AG_QUOTA", `${connectionId.slice(0, 8)} | refresh failed: ${e.message}`);
    return quotaCache.get(connectionId) || null;
  }
}

/**
 * Handle Antigravity 409/429 — refresh RAM cache and return model resetAt when exhausted.
 * Called from chat handler error path.
 * @returns {number|null} resetAt timestamp ms (for resetsAtMs passthrough) or null
 */
export async function handleAntigravityQuotaError(connectionId, status, model, accessToken, providerSpecificData, upstreamResetMs = null) {
  // ErrorInfo/RetryInfo is authoritative even if the quota endpoint is down or
  // optimistic. No quota probe or short retry is needed before this deadline.
  if (Number.isFinite(upstreamResetMs) && upstreamResetMs > Date.now()) {
    const cached = quotaCache.get(connectionId) || {};
    const previous = getAntigravityModelQuota(cached, model);
    const deadline = Math.max(upstreamResetMs, previous?.remainingPercentage <= 0 ? Date.parse(previous.resetAt) || 0 : 0);
    await rememberAntigravityQuota(connectionId, { ...cached, [model]: {
      remainingPercentage: 0, resetAt: new Date(deadline).toISOString(),
    } });
    return deadline;
  }
  const known = getAntigravityModelQuota(quotaCache.get(connectionId), model);
  if (known?.remainingPercentage <= 0 && Date.parse(known.resetAt) > Date.now()) return Date.parse(known.resetAt);
  log.info("AG_QUOTA", `${connectionId.slice(0, 8)} | ${status} on ${model} — refreshing quota`);

  // Throttle applies to error paths too: one quota request per account/30s.
  // The first 409/429 populates cache; concurrent or repeated errors reuse it.
  const quotas = await refreshAntigravityQuota(connectionId, accessToken, providerSpecificData);
  const quota = getAntigravityModelQuota(quotas, model);

  // Strike breaker: count every 429 whose quota reading is either optimistic
  // (remaining > 0) or unavailable (quota API 403/error). 3 within the window
  // => the pair is unhealthy regardless of what the API claims; block 15m.
  // 409 counts too by design: Antigravity signals pool exhaustion with 409 as
  // well (see #3561 — "skip exhausted account/model quota before upstream
  // retry" was motivated by 409/429 pairs), and poisoning by transient 409s
  // requires 3 of them inside 60 seconds on the same pair.
  if (!quota || quota.remainingPercentage > 0) {
    const key = `${connectionId}|${model}`;
    const now = Date.now();
    const strike = strikeCounts.get(key);
    // Fixed window anchored at the FIRST qualifying strike: three 429s must
    // all land within 60s of that first one, not within 60s of each other.
    const windowStart = strike && now - strike.windowStart <= STRIKE_WINDOW_MS ? strike.windowStart : now;
    const count = strike && windowStart === strike.windowStart ? strike.count + 1 : 1;
    strikeCounts.set(key, { count, windowStart });
    if (count >= STRIKE_THRESHOLD) {
      strikeCounts.delete(key);
      const blockedUntil = now + STRIKE_BLOCK_MS;
      const reading = quota ? `${Math.round(quota.remainingPercentage)}%` : "unknown";
      log.warn("AG_QUOTA", `${connectionId.slice(0, 8)} | STRIKE_${status} ${model} — ${count}x 429 (quota ${reading}); CACHE_BLOCK 15m`);
      // Synthesize a 0% entry in the shared cache so the auth pre-filter skips
      // this pair on subsequent requests too, not just the current retry loop
      // (the chat handler does not persist modelLock_* for this path).
      const cached = quotaCache.get(connectionId) || {};
      cached[model] = { remainingPercentage: 0, resetAt: new Date(blockedUntil).toISOString() };
      quotaCache.set(connectionId, cached);
      strikeBlocks.set(key, blockedUntil);
      await rememberAntigravityQuota(connectionId, cached);
      return blockedUntil;
    }
    return null;
  }

  // Healthy-but-exhausted reading: clear strikes and use the exact resetAt.
  strikeCounts.delete(`${connectionId}|${model}`);
  if (!quota.resetAt) return null;

  const resetMs = new Date(quota.resetAt).getTime();
  if (resetMs <= Date.now()) return null;

  // Cache-block the requested model under its model name
  const cached = quotaCache.get(connectionId) || {};
  cached[model] = { remainingPercentage: 0, resetAt: quota.resetAt };
  quotaCache.set(connectionId, cached);
  await rememberAntigravityQuota(connectionId, cached);

  log.warn("AG_QUOTA", `${connectionId.slice(0, 8)} | UPSTREAM_${status} ${model} — quota exhausted; CACHE_BLOCK until ${quota.resetAt}`);
  return resetMs;
}
