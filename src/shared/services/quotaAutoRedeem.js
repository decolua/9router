// Quota auto-redeem: opt-in, spends a reset (Claude "limit reset" grant / Codex reset credit)
// shortly before it expires unused, only when it buys usable quota. Resets are irreversible, so
// every upstream consume is preceded by a persisted pending marker and is never retried blindly.
import { getClaudeUsage, consumeClaudeResetGrant } from "open-sse/services/usage/claude.js";
import {
  getCodexUsage,
  getCodexRateLimitResetCredits,
  consumeCodexRateLimitResetCredit,
} from "open-sse/services/usage/codex.js";
import { buildClearModelLocksUpdate } from "open-sse/services/accountFallback.js";
import { QUOTA_AUTOPING_CONFIG } from "@/shared/constants/config";

const C = QUOTA_AUTOPING_CONFIG;

function toMs(value) {
  if (value === null || value === undefined || value === "") return NaN;
  return new Date(value).getTime();
}

function toFiniteNumber(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function usedPercent(quota) {
  const used = toFiniteNumber(quota?.used);
  if (used === null) return null;
  const total = toFiniteNumber(quota?.total);
  return total !== null && total > 0 ? (used / total) * 100 : used;
}

// Claude grant.clears ids -> quota windows reported by getClaudeUsage. Unmapped ids and
// windows absent from usage count for nothing (fail closed).
export function mapClaudeClearsToQuotas(clears, quotas, cfg = C.autoRedeem) {
  const names = new Set();
  for (const clear of Array.isArray(clears) ? clears : []) {
    let name = cfg.claudeClearsQuotaKeys?.[clear];
    if (!name && typeof clear === "string" && clear.startsWith(cfg.claudeModelWeeklyClearPrefix)) {
      name = `weekly ${clear.slice(cfg.claudeModelWeeklyClearPrefix.length)} (7d)`;
    }
    if (name && quotas?.[name]) names.add(name);
  }
  return [...names].map((name) => quotas[name]);
}

function getClaudeCandidates(usage, nowMs) {
  const grants = usage?.resetCredits?.grants;
  if (!Array.isArray(grants)) return [];
  return grants
    .filter((grant) => !grant.paused && Number(grant.resetsLeft) > 0 && toMs(grant.endsAt) > nowMs)
    .map((grant) => ({
      grantId: grant.id,
      expiresAt: grant.endsAt,
      expiresAtMs: toMs(grant.endsAt),
      usableNow: grant.usableNow,
      clears: grant.clears,
    }));
}

function getCodexCandidates(credits, nowMs) {
  const list = Array.isArray(credits?.credits) ? credits.credits : [];
  return list
    .filter((credit) => credit?.status === "available" && toMs(credit.expiresAt) > nowMs)
    .map((credit) => ({
      grantId: null,
      expiresAt: credit.expiresAt,
      expiresAtMs: toMs(credit.expiresAt),
      usableNow: true,
      clears: null,
    }));
}

function wasRedeemedRecently(connection, nowMs, cfg) {
  const lastMs = toMs(connection?.lastAutoRedeemAt);
  return Number.isFinite(lastMs) && nowMs - lastMs < cfg.minRedeemIntervalMs;
}

/**
 * Pure decision: should one reset be redeemed now, and which?
 * @returns {{ redeem: true, candidate, reason } | { redeem: false, reason }}
 */
export function decideAutoRedeem({ provider, usage, credits = null, connection = null, nowMs = Date.now(), cfg = C.autoRedeem }) {
  if (wasRedeemedRecently(connection, nowMs, cfg)) return { redeem: false, reason: "recently-redeemed" };

  let candidates;
  if (provider === "claude") {
    if (toMs(usage?.resetCredits?.cooldownUntil) > nowMs) return { redeem: false, reason: "cooldown" };
    candidates = getClaudeCandidates(usage, nowMs);
  } else if (provider === "codex") {
    candidates = getCodexCandidates(credits, nowMs);
  } else {
    return { redeem: false, reason: "unsupported-provider" };
  }
  if (candidates.length === 0) return { redeem: false, reason: "no-candidate" };

  const quotas = usage?.quotas || {};
  candidates.sort((a, b) => a.expiresAtMs - b.expiresAtMs);

  for (const candidate of candidates) {
    const msLeft = candidate.expiresAtMs - nowMs;
    if (msLeft > cfg.leadMs) continue;
    // Some Claude grants are only usable while at the limit.
    if (provider === "claude" && candidate.usableNow !== true) continue;

    // A Codex credit resets every window; a Claude grant only the ones it lists.
    const windows = provider === "codex"
      ? Object.values(quotas)
      : mapClaudeClearsToQuotas(candidate.clears, quotas, cfg);
    if (windows.length === 0) continue;

    const blocked = windows.some((quota) => {
      const pct = usedPercent(quota);
      if (pct === null || pct < cfg.blockedPct) return false;
      const resetMs = toMs(quota.resetAt);
      // A window that resets naturally soon gains nothing from a redeem.
      return !Number.isFinite(resetMs) || resetMs - nowMs >= cfg.minNaturalResetMs;
    });
    if (blocked) return { redeem: true, candidate, reason: "blocked" };

    if (msLeft <= cfg.lastCallMs) {
      const maxUsed = Math.max(...windows.map((quota) => usedPercent(quota) ?? 0));
      if (maxUsed >= cfg.lastCallMinUsedPct) return { redeem: true, candidate, reason: "last-call" };
    }
  }
  return { redeem: false, reason: "not-worth-it" };
}

function buildProxyOptions(cfg) {
  return {
    connectionProxyEnabled: cfg.connectionProxyEnabled === true,
    connectionProxyUrl: cfg.connectionProxyUrl || "",
    connectionNoProxy: cfg.connectionNoProxy || "",
    vercelRelayUrl: cfg.vercelRelayUrl || "",
    strictProxy: false,
  };
}

// Defaults are wrapped so a module binding is read only when that call actually runs.
function resolveRedeemDeps(deps) {
  return {
    ...deps,
    getClaudeUsage: deps.getClaudeUsage ?? ((...args) => getClaudeUsage(...args)),
    getCodexUsage: deps.getCodexUsage ?? ((...args) => getCodexUsage(...args)),
    getCodexRateLimitResetCredits: deps.getCodexRateLimitResetCredits ?? ((...args) => getCodexRateLimitResetCredits(...args)),
    consumeClaudeResetGrant: deps.consumeClaudeResetGrant ?? ((...args) => consumeClaudeResetGrant(...args)),
    consumeCodexRateLimitResetCredit: deps.consumeCodexRateLimitResetCredit ?? ((...args) => consumeCodexRateLimitResetCredit(...args)),
    buildClearModelLocksUpdate: deps.buildClearModelLocksUpdate ?? buildClearModelLocksUpdate,
    randomUUID: deps.randomUUID ?? (() => crypto.randomUUID()),
  };
}

export function autoRedeemKey(provider, connectionId) {
  return `redeem:${provider}:${connectionId}`;
}

async function readSnapshot(provider, connection, proxyOptions, d) {
  if (provider === "claude") {
    const usage = await d.getClaudeUsage(connection.accessToken, proxyOptions);
    const count = toFiniteNumber(usage?.resetCredits?.availableCount);
    return { usage, credits: null, count };
  }
  const credits = await d.getCodexRateLimitResetCredits(connection.accessToken, proxyOptions, connection.providerSpecificData);
  return { usage: null, credits, count: toFiniteNumber(credits?.availableCount) };
}

function buildRedeemedUpdate(connection, d, at) {
  return {
    autoRedeemPending: null,
    lastAutoRedeemAt: at,
    // A consumed reset frees the windows now; drop stored model locks like the manual routes do.
    testStatus: "active",
    ...d.buildClearModelLocksUpdate(connection),
  };
}

// A marker means an earlier consume ended with an unknown result: only read back, never re-consume.
async function reconcilePending(provider, connection, proxyOptions, d) {
  const marker = connection.autoRedeemPending;
  const { count } = await readSnapshot(provider, connection, proxyOptions, d);
  const countBefore = toFiniteNumber(marker?.countBefore);

  if (count !== null && countBefore !== null && count < countBefore) {
    await d.updateProviderConnection(connection.id, buildRedeemedUpdate(connection, d, new Date().toISOString()));
    console.log(`[AutoRedeem] ${provider}:${connection.id}: pending redeem confirmed by readback`);
    return;
  }
  if (toMs(marker?.expiresAt) <= Date.now()) {
    await d.updateProviderConnection(connection.id, { autoRedeemPending: null });
    console.log(`[AutoRedeem] ${provider}:${connection.id}: pending redeem cleared, reset expired`);
  }
}

function isDefinitiveRejection(provider, result) {
  const is4xx = result?.status >= 400 && result?.status < 500;
  if (provider === "codex") return result?.noCredit === true || is4xx;
  return is4xx;
}

/**
 * Run one auto-redeem check for a connection. Caller handles thrown errors (failure cooldown).
 * @param {object} state - shared scheduler state ({ failureCache, redeemCheckCache })
 */
export async function runAutoRedeemForConnection(conn, provider, deps, state) {
  const cfg = C.autoRedeem;
  if (!cfg) return;
  const d = resolveRedeemDeps(deps);
  const key = autoRedeemKey(provider, conn.id);
  state.failureCache ??= {};
  state.redeemCheckCache ??= {};

  const nowMs = Date.now();
  const failedAt = state.failureCache[key];
  if (failedAt && nowMs - failedAt < C.failureCooldownMs) return;
  const checkedAt = state.redeemCheckCache[key];
  if (checkedAt && nowMs - checkedAt < cfg.checkIntervalMs) return;
  state.redeemCheckCache[key] = nowMs;

  const proxyCfg = await d.resolveConnectionProxyConfig(conn.providerSpecificData);
  const proxyOptions = buildProxyOptions(proxyCfg);

  let connection = conn;
  try {
    const r = await d.refreshAndUpdateCredentials(connection, false, proxyOptions);
    connection = r.connection;
  } catch (e) {
    state.failureCache[key] = Date.now();
    console.warn(`[AutoRedeem] ${provider}:${conn.id}: refresh failed: ${e.message}`);
    return;
  }

  if (connection.autoRedeemPending) {
    await reconcilePending(provider, connection, proxyOptions, d);
    return;
  }

  const snapshot = await readSnapshot(provider, connection, proxyOptions, d);
  // Skip the Codex usage call when no credit could qualify anyway.
  if (provider === "codex" && decideAutoRedeem({ provider, usage: { quotas: {} }, credits: snapshot.credits, connection, cfg }).reason === "no-candidate") return;
  const usage = provider === "claude"
    ? snapshot.usage
    : await d.getCodexUsage(connection.accessToken, proxyOptions);
  const decision = decideAutoRedeem({ provider, usage, credits: snapshot.credits, connection, nowMs: Date.now(), cfg });
  if (!decision.redeem) return;

  const { candidate } = decision;
  const requestId = d.randomUUID();
  // Persist intent before the irreversible call; a crash or unknown result leaves this behind.
  await d.updateProviderConnection(connection.id, {
    autoRedeemPending: {
      at: new Date().toISOString(),
      grantId: candidate.grantId ?? null,
      countBefore: snapshot.count,
      requestId,
      expiresAt: candidate.expiresAt,
    },
  });

  let result;
  try {
    result = provider === "claude"
      ? await d.consumeClaudeResetGrant(connection.accessToken, candidate.grantId, proxyOptions, requestId)
      : await d.consumeCodexRateLimitResetCredit(connection.accessToken, requestId, proxyOptions);
  } catch (e) {
    state.failureCache[key] = Date.now();
    console.warn(`[AutoRedeem] ${provider}:${connection.id}: redeem result unknown, kept pending: ${e.message}`);
    return;
  }

  if (result?.ok) {
    delete state.failureCache[key];
    await d.updateProviderConnection(connection.id, buildRedeemedUpdate(connection, d, new Date().toISOString()));
    console.log(`[AutoRedeem] ${provider}:${connection.id}: redeemed (${decision.reason}, expires ${candidate.expiresAt})`);
    return;
  }

  state.failureCache[key] = Date.now();
  if (isDefinitiveRejection(provider, result)) {
    await d.updateProviderConnection(connection.id, { autoRedeemPending: null });
    console.warn(`[AutoRedeem] ${provider}:${connection.id}: redeem rejected (${result?.status ?? "?"})`);
    return;
  }
  console.warn(`[AutoRedeem] ${provider}:${connection.id}: redeem result unknown (${result?.status ?? "?"}), kept pending`);
}
