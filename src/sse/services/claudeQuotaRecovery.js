/**
 * Recover Claude OAuth model locks invalidated by a usage reset outside 9router.
 *
 * A Claude 429 carries the upstream window reset time (often hours or days away),
 * and the local model lock keeps that deadline. A limit reset grant consumed in
 * claude.ai or Claude Code frees the upstream window immediately, but the lock
 * would keep rejecting requests until the old deadline. Before reporting every
 * account as limited, ask the OAuth usage endpoint whether the window is still
 * exhausted and clear the stale lock when it is not.
 */

import { getProviderConnections, updateProviderConnection } from "@/lib/localDb";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { isModelLockActive, buildClearModelLocksUpdate } from "open-sse/services/accountFallback.js";
import { getClaudeUsage } from "open-sse/services/usage/claude.js";
import { refreshAndUpdateCredentials } from "@/app/api/usage/[connectionId]/route.js";
import * as log from "../utils/logger.js";

// A genuinely limited account keeps failing requests, so cap the probes at one
// usage read per connection every 5 min instead of adding one GET per request.
// Matches the usage cache TTL so a probe never reads fresher data than the UI.
const PROBE_TTL_MS = 300_000;
const probeTimes = new Map();

function buildProxyOptions(config) {
  return {
    connectionProxyEnabled: config.connectionProxyEnabled === true,
    connectionProxyUrl: config.connectionProxyUrl || "",
    connectionNoProxy: config.connectionNoProxy || "",
    vercelRelayUrl: config.vercelRelayUrl || "",
    strictProxy: false,
  };
}

function isWindowExhausted(window) {
  if (!window || typeof window !== "object") return false;
  if (typeof window.used === "number") return window.used >= 100;
  if (typeof window.remainingPercentage === "number") return window.remainingPercentage <= 0;
  return false;
}

/**
 * Return true only when a live Claude OAuth usage payload explicitly shows
 * capacity available for the requested model (all applicable windows < 100%).
 * Any error payload or missing quota data returns false so the lock stays.
 * @param {object|null|undefined} usage
 * @param {string|null} model
 * @returns {boolean}
 */
export function isClaudeUsageAvailable(usage, model = null) {
  if (usage?.plan !== "Claude Code") return false;
  const quotas = usage?.quotas;
  if (!quotas || typeof quotas !== "object") return false;

  const entries = Object.entries(quotas).filter(([, w]) =>
    w && typeof w === "object" && (typeof w.used === "number" || typeof w.remainingPercentage === "number")
  );
  if (entries.length === 0) return false;

  if (isWindowExhausted(quotas["session (5h)"])) return false;
  if (isWindowExhausted(quotas["weekly (7d)"])) return false;

  const lowerModel = model ? String(model).toLowerCase() : null;
  for (const [key, window] of entries) {
    const match = key.match(/^weekly (.+) \(7d\)$/);
    if (!match) continue;
    const family = match[1].trim().toLowerCase();
    // When a model is specified, only block on a matching model-scoped weekly
    // window; for an account-level lock (model === null), require every window.
    if (!lowerModel || lowerModel.includes(family)) {
      if (isWindowExhausted(window)) return false;
    }
  }

  return true;
}

async function probeConnection(conn, model) {
  let connection = conn;
  try {
    const proxyConfig = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
    const proxyOptions = buildProxyOptions(proxyConfig);

    try {
      const refreshed = await refreshAndUpdateCredentials(connection, false, proxyOptions);
      connection = refreshed.connection || connection;
    } catch (refreshError) {
      log.debug("AUTH", `claude | refresh before usage probe failed: ${refreshError.message}`);
    }
    if (!connection.accessToken) return false;

    const usage = await getClaudeUsage(connection.accessToken, proxyOptions, { force: true });
    if (!isClaudeUsageAvailable(usage, model)) return false;

    await updateProviderConnection(connection.id, {
      testStatus: "active",
      ...buildClearModelLocksUpdate(connection),
    });
    log.info("AUTH", `claude | upstream usage reset detected, cleared locks for ${connection.id?.slice(0, 8)}`);
    return true;
  } catch (error) {
    log.debug("AUTH", `claude | usage recovery probe failed: ${error.message}`);
    return false;
  }
}

/**
 * Probe locked Claude OAuth connections and clear locks the upstream has released.
 * @param {string} providerId - resolved provider id
 * @param {string|null} model - requested model
 * @returns {Promise<boolean>} true when at least one connection was unlocked
 */
export async function recoverClaudeRateLimitLocks(providerId, model) {
  if (providerId !== "claude") return false;

  try {
    const connections = await getProviderConnections({ provider: providerId, isActive: true });
    const now = Date.now();
    for (const [id, probedAt] of probeTimes) {
      if (now - probedAt >= PROBE_TTL_MS) probeTimes.delete(id);
    }

    const locked = connections.filter((conn) =>
      conn.authType === "oauth" && isModelLockActive(conn, model) && Number(conn.errorCode) === 429
    );
    if (locked.length === 0) return false;

    let recovered = false;
    for (const conn of locked) {
      if (now - (probeTimes.get(conn.id) || 0) < PROBE_TTL_MS) continue;
      // Claim the slot before awaiting so concurrent requests share one probe.
      probeTimes.set(conn.id, now);
      if (await probeConnection(conn, model)) recovered = true;
    }
    return recovered;
  } catch (error) {
    log.debug("AUTH", `claude | usage recovery failed: ${error.message}`);
    return false;
  }
}
