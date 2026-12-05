// Remaining-quota snapshot for every active account, served by GET /v1/quota.
//
// Reading usage costs one upstream call per account, so no request can cause one
// directly: an account's answer is cached for ttlMs (10 minutes) and every request
// in that time is served from it. Concurrent reads of one account share a single
// call, and accounts are read a few at a time.
//
// Account names are display labels: an e-mail address is masked, because the
// caller holds an API key, not a dashboard login.

export const SNAPSHOT_CONFIG = {
  ttlMs: 10 * 60000,    // how long one account's answer is served without asking again
  errorTtlMs: 60000,    // a failed read is retried sooner than that, but not on every request
  concurrency: 4,
  maxDetailLength: 200,
};

const C = SNAPSHOT_CONFIG;

// Survive Next.js hot reload; one cache per server process.
const g = (global.__quotaSnapshotCache ??= { entries: new Map(), inflight: new Map() });

/**
 * Map a provider's quota key to a window class. Weekly is checked first because a
 * key like "weekly sonnet (7d)" must not fall into the 5h bucket.
 * @returns {"fiveHour"|"weekly"|null}
 */
export function classifyWindow(quotaKey) {
  const key = String(quotaKey || "").toLowerCase();
  if (/week|7d/.test(key)) return "weekly";
  if (/session|5h/.test(key)) return "fiveHour";
  return null;
}

function toMs(value) {
  if (value == null || value === "") return null;
  const ms = typeof value === "number" ? value : new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function finite(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function iso(ms) {
  return ms == null ? null : new Date(ms).toISOString();
}

function usedPercentOf(quota) {
  if (!quota || quota.unlimited === true) return null;
  const total = Number(quota.total);
  const used = Number(quota.used);
  if (Number.isFinite(total) && total > 0 && Number.isFinite(used)) {
    return Math.max(0, Math.min(100, Math.round((used / total) * 100)));
  }
  const remainingPct = Number(quota.remainingPercentage);
  if (Number.isFinite(remainingPct)) return Math.max(0, Math.min(100, Math.round(100 - remainingPct)));
  return null;
}

/** Mask the local part of an e-mail address; anything else is returned as given. */
export function maskLabel(value) {
  const text = String(value ?? "").trim();
  const at = text.indexOf("@");
  if (at <= 0) return text;
  return `${text[0]}***${text.slice(at)}`;
}

export function accountName(conn) {
  const label = conn.name || conn.email || conn.displayName;
  return label ? maskLabel(label) : `${String(conn.id).slice(0, 8)}…`;
}

/**
 * One provider quota entry in a stable shape. Providers disagree on which of
 * used / remaining / total they send, so the missing ones are derived.
 */
export function normalizeQuota(quotaKey, quota) {
  const used = finite(quota?.used);
  const total = finite(quota?.total);
  let remaining = finite(quota?.remaining);
  if (remaining == null && used != null && total != null) remaining = Math.max(0, total - used);
  const usedPercent = usedPercentOf(quota);
  return {
    window: classifyWindow(quotaKey),
    used,
    total,
    remaining,
    usedPercent,
    remainingPercent: usedPercent == null ? null : 100 - usedPercent,
    unlimited: quota?.unlimited === true,
    resetAt: iso(toMs(quota?.resetAt)),
  };
}

/** What the usage route answered, reduced to what a client needs. */
export function normalizeUsage(usage) {
  if (!usage || typeof usage !== "object") return { error: "no usage answer" };
  if (usage.error) return { error: String(usage.error).slice(0, C.maxDetailLength) };
  const quotas = {};
  if (usage.quotas && typeof usage.quotas === "object") {
    for (const [key, quota] of Object.entries(usage.quotas)) {
      if (quota && typeof quota === "object") quotas[key] = normalizeQuota(key, quota);
    }
  }
  const out = { quotas };
  if (typeof usage.plan === "string") out.plan = usage.plan;
  if (typeof usage.limitReached === "boolean") out.limitReached = usage.limitReached;
  if (Object.keys(quotas).length === 0 && typeof usage.message === "string") {
    out.message = usage.message.slice(0, C.maxDetailLength);
  }
  return out;
}

// A stale entry keeps its last good data and fetchedAt; the age that matters for
// "may I ask again" is that of the last attempt, successful or not.
function isFresh(entry, now) {
  const age = now - (entry.retriedAt ?? entry.fetchedAt);
  return age < (entry.error ? C.errorTtlMs : C.ttlMs);
}

async function readOne(conn, deps, now) {
  const cached = g.entries.get(conn.id);
  if (cached && isFresh(cached, now)) return cached;
  if (g.inflight.has(conn.id)) return g.inflight.get(conn.id);

  const pending = (async () => {
    let entry;
    try {
      const view = normalizeUsage(await deps.fetchUsage(conn));
      entry = { fetchedAt: deps.now(), ...view };
    } catch (e) {
      entry = { fetchedAt: deps.now(), error: String(e?.message || "usage read failed").slice(0, C.maxDetailLength) };
    }
    // A failed read must not erase the last good answer; serve it, marked stale.
    if (entry.error && cached && (!cached.error || cached.stale)) {
      entry = { ...cached, stale: true, error: entry.error, retriedAt: entry.fetchedAt };
    }
    g.entries.set(conn.id, entry);
    return entry;
  })().finally(() => g.inflight.delete(conn.id));

  g.inflight.set(conn.id, pending);
  return pending;
}

async function mapLimited(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return results;
}

function createDefaultDeps() {
  return {
    now: () => Date.now(),
    async getProviderConnections(filter) {
      const { getProviderConnections } = await import("@/lib/localDb");
      return getProviderConnections(filter);
    },
    async fetchUsage(conn) {
      return (await import("./fetchConnectionUsage.js")).fetchConnectionUsage(conn);
    },
  };
}

/**
 * @param {{provider?: string, connectionId?: string}} [filter]
 * @param {object} [deps] injected in tests
 */
export async function getQuotaSnapshot(filter = {}, deps = createDefaultDeps()) {
  const now = deps.now();
  const all = await deps.getProviderConnections({ isActive: true });

  // An account that was removed or switched off must not keep a cached answer.
  const live = new Set(all.map((c) => c.id));
  for (const id of g.entries.keys()) if (!live.has(id)) g.entries.delete(id);

  const conns = all.filter((c) =>
    (!filter.provider || c.provider === filter.provider) &&
    (!filter.connectionId || c.id === filter.connectionId));

  const accounts = await mapLimited(conns, C.concurrency, async (conn) => {
    const { fetchedAt, retriedAt, ...view } = await readOne(conn, deps, now);
    return {
      id: conn.id,
      provider: conn.provider,
      name: accountName(conn),
      ...view,
      fetchedAt: iso(fetchedAt),
      ...(retriedAt ? { retriedAt: iso(retriedAt) } : {}),
    };
  });

  accounts.sort((a, b) => a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name));
  return { generatedAt: iso(now), accounts };
}

/** Test hook: forget every cached answer. */
export function resetQuotaSnapshotCache() {
  g.entries.clear();
  g.inflight.clear();
}
