import { getCodexUsage, getUsageForProvider } from "open-sse/services/usage.js";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";

// Keep raw windows, not model-specific decisions or credentials. A later 429
// invalidates even reads that were still in flight when the error arrived.
const cache = globalThis.__accountRoutingQuota ??= new Map();

export function invalidateQuota(id) {
  cache.delete(id);
}

async function fetchUsage(connection) {
  const proxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
  const canRefresh = connection.authType !== "apikey" && connection.authType !== "api_key";
  const read = async force => {
    let current = connection;
    if (canRefresh) {
      const { refreshAndUpdateCredentials } = await import("@/app/api/usage/[connectionId]/route.js");
      current = (await refreshAndUpdateCredentials(connection, force, proxy)).connection;
    }
    if (!current) return null;
    const signal = AbortSignal.timeout(8000);
    if (current.provider === "codex") return current.accessToken ? getCodexUsage(current.accessToken, proxy, signal) : null;
    if (current.provider === "kiro") return getUsageForProvider(current, proxy, { signal });
    return null;
  };
  const usage = await read(false);
  const message = usage?.message || "";
  return canRefresh && /\(401\)|authentication expired|rejected the current token/i.test(message) ? read(true) : usage;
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

export function measuredQuota(snapshot, model, window, provider = "codex") {
  const quota = provider === "kiro" ? kiroRoutingQuota(snapshot?.usage) : quotaForModel(snapshot?.usage, model, window);
  if (quota?.remaining === 0) snapshot.empty?.add(model);
  if (quota?.remaining > 0) snapshot.empty?.delete(model);
  if (!quota && snapshot?.empty?.has(model)) return { unverified: true };
  return quota;
}

export function kiroRoutingQuota(usage, now = Date.now()) {
  if (!usage || usage.message) return null;
  const bucket = usage.quotas?.agentic_request ? "agentic_request" : "credit";
  const base = usage.quotas?.[bucket];
  const trial = usage.quotas?.[`${bucket}_freetrial`];
  const valid = bucket => Number.isFinite(bucket?.total) && bucket.total > 0 && Number.isFinite(bucket.used) && bucket.used >= 0;
  const baseReset = Date.parse(base?.resetAt);
  if (!valid(base) || baseReset <= now) return null;
  const reset = Number.isFinite(baseReset) ? baseReset : Infinity;
  const remaining = Math.max(0, 100 * (base.total - base.used) / base.total);
  if (remaining > 0) return { remaining, reset };
  const trialEnd = Date.parse(trial?.resetAt);
  // Trial credits can still serve requests when the base balance is empty.
  // Do not grant a loan or declare the account exhausted on ambiguous trial data.
  if (trial && !(trialEnd <= now) && (!valid(trial) || trial.used < trial.total)) return null;
  return { remaining: 0, recovery: Number.isFinite(reset) ? reset : null };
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
