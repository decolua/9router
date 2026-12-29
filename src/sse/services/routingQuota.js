import { getCodexUsage } from "open-sse/services/usage.js";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";

// Keep raw windows, not model-specific decisions or credentials. A later 429
// invalidates even reads that were still in flight when the error arrived.
const cache = globalThis.__accountRoutingQuota ??= new Map();

export function invalidateQuota(id) {
  cache.delete(id);
}

async function fetchUsage(connection) {
  const { refreshAndUpdateCredentials } = await import("@/app/api/usage/[connectionId]/route.js");
  const proxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
  const read = async force => {
    const result = await refreshAndUpdateCredentials(connection, force, proxy);
    if (!result.connection?.accessToken) return null;
    return getCodexUsage(result.connection.accessToken, proxy, AbortSignal.timeout(8000));
  };
  const usage = await read(false);
  return usage?.message?.includes("(401)") ? read(true) : usage;
}

export async function quotaSnapshot(conn, ttlSeconds, load = fetchUsage) {
  const now = Date.now();
  const cached = cache.get(conn.id);
  if (cached?.pending) return cached.pending;
  if (cached && now < cached.checkedAt + ttlSeconds * 1000 && now < cached.expiresAt) return cached;
  // Keep the fact that a window was empty across an unsuccessful refresh.
  // A reset time on its own is not evidence of restored capacity.
  const entry = { empty: cached?.empty || new Set() };
  cache.set(conn.id, entry);
  entry.pending = Promise.resolve().then(() => load(conn)).catch(() => null).then(usage => {
    if (cache.get(conn.id) !== entry) return null;
    delete entry.pending;
    entry.checkedAt = Date.now();
    entry.usage = usage?.message ? null : usage;
    const resets = Object.values(entry.usage?.quotas || {}).map(w => Date.parse(w?.resetAt)).filter(t => t > entry.checkedAt);
    entry.expiresAt = entry.usage ? Math.min(...resets) : entry.checkedAt + 5000;
    return entry;
  });
  return entry.pending;
}

export function measuredQuota(snapshot, model, window) {
  const quota = quotaForModel(snapshot?.usage, model, window);
  if (quota?.remaining === 0) snapshot.empty?.add(model);
  if (quota?.remaining > 0) snapshot.empty?.delete(model);
  if (!quota && snapshot?.empty?.has(model)) return { unverified: true };
  return quota;
}

export function quotaForModel(usage, model, window = "limiting", now = Date.now()) {
  if (!usage || usage.message) return null;
  const special = /spark/i.test(model) ? "spark" : /review/i.test(model) ? "review" : null;
  const limited = usage.limitReached === true || (special && usage[`${special}LimitReached`] === true);
  const windows = [];
  let incomplete = false;
  for (const [name, w] of Object.entries(usage.quotas || {})) {
    if (name.includes("_") && (!special || !name.startsWith(`${special}_`))) continue;
    const reset = Date.parse(w?.resetAt);
    const remaining = w?.remainingPercentage ?? (Number.isFinite(w?.used) && w.total > 0 ? 100 * (w.total - w.used) / w.total : NaN);
    if (!Number.isFinite(remaining) || remaining < 0 || remaining > 100 || reset <= now) {
      incomplete = true;
      continue;
    }
    windows.push({ name, remaining, reset: reset > now ? reset : Infinity });
  }
  const empty = windows.filter(w => w.remaining === 0);
  if (limited || empty.length) {
    const recovery = Math.max(...empty.map(w => w.reset));
    return { remaining: 0, recovery: !incomplete && Number.isFinite(recovery) ? recovery : null };
  }
  if (incomplete || !windows.some(w => !w.name.includes("_"))) return null;
  const remaining = Math.min(...windows.map(w => w.remaining));
  const ranked = windows.filter(w => window === "limiting" ? w.remaining === remaining : w.name.endsWith(window));
  return { remaining, reset: Math.min(...ranked.map(w => w.reset)) };
}
