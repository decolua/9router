import { getProviderConnections } from "@/lib/db/index.js";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { getCodexUsage } from "open-sse/services/usage/codex.js";
import { releaseRateLimitFromUsage } from "./auth.js";
import * as log from "../utils/logger.js";

const INTERVAL_MS = 10 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10_000;
const QUOTA_ERROR = /\busage_limit_reached\b|\busage limit (?:has been )?reached\b/i;

const monitor = globalThis.__codexQuotaMonitor ??= { interval: null, running: false };

function shouldCheck(connection) {
  return connection.provider === "codex" &&
    connection.authType === "oauth" &&
    connection.isActive === true &&
    connection.autoRecoverQuota === true &&
    Boolean(connection.accessToken) &&
    Number(connection.errorCode) === 429 &&
    QUOTA_ERROR.test(connection.lastError || "");
}

function quotaAvailable(usage) {
  if (usage?.limitReached !== false || usage.message || usage.reviewLimitReached || usage.sparkLimitReached) {
    return false;
  }
  const windows = [usage.quotas?.session, usage.quotas?.weekly].filter(Boolean);
  return windows.length > 0 && windows.every(({ remaining }) => Number.isFinite(remaining) && remaining > 0);
}

export async function runCodexQuotaMonitorTick() {
  if (monitor.running) return;
  monitor.running = true;
  try {
    const connections = await getProviderConnections({ provider: "codex", isActive: true });
    for (const connection of connections.filter(shouldCheck)) {
      try {
        const proxyOptions = await resolveConnectionProxyConfig(connection.providerSpecificData);
        const startedAt = Date.now();
        const usage = await getCodexUsage(connection.accessToken, proxyOptions, {
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (quotaAvailable(usage)) {
          await releaseRateLimitFromUsage(connection.id, usage, startedAt, (current) =>
            shouldCheck(current) &&
            current.accessToken === connection.accessToken &&
            current.lastErrorAt === connection.lastErrorAt &&
            current.providerSpecificData?.chatgptAccountId === connection.providerSpecificData?.chatgptAccountId
          );
        }
      } catch {
        log.debug("CODEX_QUOTA", "Quota check failed; keeping the connection state");
      }
    }
  } catch {
    log.warn("CODEX_QUOTA", "Could not read Codex connections for quota recovery");
  } finally {
    monitor.running = false;
  }
}

export function startCodexQuotaMonitor() {
  if (monitor.interval || process.env.NEXT_PHASE === "phase-production-build") return;
  monitor.interval = setInterval(runCodexQuotaMonitorTick, INTERVAL_MS);
  monitor.interval.unref?.();
}
