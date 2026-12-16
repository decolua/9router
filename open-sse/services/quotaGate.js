/**
 * Quota-aware connection gate — in-memory snapshot of the most recent usage
 * read per connection. Credential selection uses it to skip connections whose
 * measured quota window is already exhausted until its resetAt (#6105).
 *
 * Only fresh, real measurements are trusted: message-only/error payloads,
 * unlimited windows, and windows without a numeric remaining percentage are
 * ignored so a failed usage read can never disable a working connection.
 */

// Ignore snapshots older than a week — long enough to cover a weekly window,
// short enough that abandoned state cannot gate a connection forever.
export const QUOTA_SNAPSHOT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// connectionId → { quotas, measuredAt }
const quotaSnapshots = new Map();

export function getWindowRemainingPercent(window) {
  if (!window || typeof window !== "object" || window.unlimited) return null;
  if (typeof window.remainingPercentage === "number") return window.remainingPercentage;
  const total = Number(window.total);
  const used = Number(window.used);
  if (total > 0 && Number.isFinite(used)) return ((total - used) / total) * 100;
  return null;
}

function getWindowReset(window) {
  const resetAt = window?.resetAt;
  if (!resetAt) return null;
  const ms = typeof resetAt === "number" ? resetAt : Date.parse(resetAt);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return { resetAt, ms };
}

function normalizeModel(model) {
  if (!model || typeof model !== "string") return "";
  const slash = model.lastIndexOf("/");
  const base = slash >= 0 ? model.slice(slash + 1) : model;
  return base.replace(/\([^()]+\)\s*$/, "").trim().toLowerCase();
}

// "weekly sonnet (7d)" / "weekly glm-5.2 (7d)" are scoped to a model; plain
// window names ("Session (5h)", "Weekly (7d)", "monthly") are account-level.
function getModelScopeFromKey(key) {
  const match = /^(?:weekly|monthly|daily|session)\s+(.+?)\s*\(/i.exec(String(key || ""));
  return match ? match[1].trim().toLowerCase() : null;
}

function windowAppliesToModel(key, model) {
  const scope = getModelScopeFromKey(key);
  if (!scope) return true;
  const cleanModel = normalizeModel(model);
  if (!cleanModel) return false;
  return cleanModel === scope || cleanModel.includes(scope) || scope.includes(cleanModel);
}

/**
 * Store the last measured usage snapshot for a connection.
 * Returns true when a usable snapshot was recorded.
 */
export function recordUsageSnapshot(connectionId, usage, measuredAt = Date.now()) {
  if (!connectionId) return false;
  if (!usage || typeof usage !== "object" || Array.isArray(usage) || usage.message) return false;
  const quotas = usage.quotas;
  if (!quotas || typeof quotas !== "object" || Array.isArray(quotas)) return false;

  const normalized = {};
  for (const [key, window] of Object.entries(quotas)) {
    if (!window || typeof window !== "object" || Array.isArray(window)) continue;
    normalized[key] = window;
  }
  if (Object.keys(normalized).length === 0) return false;

  quotaSnapshots.set(connectionId, { quotas: normalized, measuredAt });
  return true;
}

export function getUsageSnapshot(connectionId) {
  return quotaSnapshots.get(connectionId) || null;
}

export function clearUsageSnapshot(connectionId) {
  if (connectionId) quotaSnapshots.delete(connectionId);
}

export function resetQuotaSnapshots() {
  quotaSnapshots.clear();
}

/**
 * Resolve whether a connection is currently blocked by its last measured quota.
 * Returns null when no blocking window is exhausted, or
 * { resetAt, resetAtMs, keys } with the earliest future reset time.
 */
export function getQuotaBlockReason(connection, model = null, now = Date.now()) {
  if (!connection?.id) return null;
  // Antigravity has its own live quota cache + strike breaker in auth.js.
  if (connection.provider === "antigravity") return null;

  const snapshot = quotaSnapshots.get(connection.id);
  if (!snapshot || !snapshot.quotas) return null;
  if (now - snapshot.measuredAt > QUOTA_SNAPSHOT_TTL_MS) return null;

  let earliest = null;
  let earliestMs = Infinity;
  const keys = [];
  for (const [key, window] of Object.entries(snapshot.quotas)) {
    if (!windowAppliesToModel(key, model)) continue;
    const remaining = getWindowRemainingPercent(window);
    if (remaining === null || remaining > 0) continue;
    const reset = getWindowReset(window);
    if (!reset || reset.ms <= now) continue;
    keys.push(key);
    if (reset.ms < earliestMs) {
      earliestMs = reset.ms;
      earliest = reset.resetAt;
    }
  }
  if (keys.length === 0) return null;
  return { resetAt: earliest, resetAtMs: earliestMs, keys };
}
