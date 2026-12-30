import { MAX_BORROWS, ROUTING_DEFAULTS, smartResetWindows, supportsQuotaRanking, validDefaults, validSharing } from "@/shared/utils/accountRouting.js";
import { measuredQuota, quotaSnapshot } from "./routingQuota.js";

function canShare(conn, keyId) {
  const s = conn.sharing;
  return !!keyId && validSharing(s) && (s.mode === "shared" || (s.mode === "selected" && s.keyIds.includes(keyId)));
}

function rank(strategy) {
  return (a, b) => {
    const quota = b.capacity - a.capacity;
    const time = a.reset - b.reset;
    return (strategy === "reset" ? time || quota : quota || time) ||
      (Date.parse(a.conn.lastUsedAt) || 0) - (Date.parse(b.conn.lastUsedAt) || 0) ||
      a.conn.id.localeCompare(b.conn.id);
  };
}

// `connections` includes locked/already tried accounts for proof of exhaustion.
// Only `available` can ever be returned. Unknown primary usage permits a normal
// upstream attempt but cannot authorize borrowing.
export async function routeAccounts({ connections, available, rule, key, model, provider,
  defaults = ROUTING_DEFAULTS, assignedIds, exhaustedIds, snapshot = quotaSnapshot }) {
  const primary = rule?.primary;
  const hasQuota = supportsQuotaRanking(provider);
  const configured = validDefaults(defaults);
  const requestedWindow = rule?.resetWindow ?? defaults?.resetWindow;
  const window = smartResetWindows(provider).includes(requestedWindow) ? requestedWindow : "limiting";
  const strategy = rule?.strategy ?? defaults?.strategy;
  const measure = async conn => {
    const lock = conn[`quotaLock_${model}`];
    if (lock?.until > Date.now()) return { remaining: 0, recovery: lock.recovery };
    if (exhaustedIds?.has(conn.id)) return { remaining: 0, recovery: null };
    if (!hasQuota) return null;
    const data = await snapshot(conn, configured ? defaults.ttlSeconds : ROUTING_DEFAULTS.ttlSeconds);
    return measuredQuota(data, model, window, provider);
  };
  const borrow = async conn => {
    if (!configured || !canShare(conn, key?.keyId)) return null;
    const q = await measure(conn);
    const capacity = q?.remaining - (conn.sharing.reserve ?? defaults.reserve);
    return capacity > 0 ? { conn, capacity, reset: q.reset } : null;
  };

  if (!primary) {
    const allowed = await Promise.all(available.map(async c => {
      if (c.sharing === undefined || (validSharing(c.sharing) && c.sharing.mode === "legacy")) return c;
      return hasQuota && await borrow(c) ? c : null;
    }));
    return { accounts: allowed.filter(Boolean) };
  }

  const owners = primary.map(id => connections.find(c => c.id === id));
  const quotas = await Promise.all(owners.map(c => c ? measure(c) : null));
  const accounts = owners.filter((c, i) => c && available.includes(c) && !quotas[i]?.unverified && quotas[i]?.remaining !== 0 &&
    (!hasQuota || !c[`quotaLock_${model}`] || quotas[i]?.remaining > 0));
  if (accounts.length || !quotas.every(q => q?.remaining === 0)) {
    return { accounts, path: "primary", reason: "assignment" };
  }

  const recovery = Math.min(...quotas.map(q => q.recovery ?? Infinity));
  const exhausted = { accounts: [], exhausted: true, retryAt: Number.isFinite(recovery) ? recovery : null };
  if (rule.mode !== "smart" || (hasQuota && !configured) || !key || key.signal?.aborted || key.borrowed.size >= MAX_BORROWS) return exhausted;
  const assigned = rule.pool === "unassigned" ? await assignedIds(provider) : null;
  const candidates = available.filter(c => !primary.includes(c.id) && !key.borrowed.has(c.id) &&
    (rule.pool !== "selected" || rule.accounts.includes(c.id)) &&
    (rule.pool !== "unassigned" || (assigned && !assigned.has(c.id))));
  if (!hasQuota) {
    // Selected pools use the admin's explicit order; other pools retain provider priority.
    const eligible = candidates.filter(c => canShare(c, key.keyId) && c.sharing.reserve === undefined &&
      !(c[`quotaLock_${model}`]?.until > Date.now()));
    if (rule.pool === "selected") eligible.sort((a, b) => rule.accounts.indexOf(a.id) - rule.accounts.indexOf(b.id));
    return eligible.length ? { accounts: eligible, path: "fallback", reason: "primary-exhausted:manual" } : exhausted;
  }
  const loans = await Promise.all(candidates.map(borrow));
  const sorted = loans.filter(c => c && (strategy !== "reset" || Number.isFinite(c.reset))).sort(rank(strategy));
  if (!sorted.length) return exhausted;
  return { accounts: sorted.map(c => c.conn), path: "fallback", reason: `primary-exhausted:${strategy}` };
}
