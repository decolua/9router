// Cooldown registry: one authoritative place that answers "is this connection
// resting, and until when?". Circuit breaker trips land here, as do quota and
// rate-limit failures from the existing fallback path, so the dashboard shows a
// single consistent view instead of two timers that disagree.
//
// In-memory on purpose: a restart is a fresh chance for every account, which is
// what you want after fixing a provider outage.

const cooldowns = new Map(); // connectionId -> { until, reason, status, strikes, provider?, model? }

const MAX_STRIKES = 4;

export function registerCooldown(connectionId, { untilMs, reason = "cooldown", status = 429, provider = null, model = null } = {}) {
  if (!connectionId || connectionId === "noauth") return null;
  const duration = Math.max(1000, Number(untilMs) || 30000);
  const prev = cooldowns.get(connectionId);
  const strikes = Math.min((prev?.strikes || 0) + 1, MAX_STRIKES);
  const entry = {
    connectionId,
    until: Date.now() + duration,
    reason,
    status,
    strikes,
    provider,
    model,
    updatedAt: Date.now(),
  };
  cooldowns.set(connectionId, entry);
  return entry;
}

export function getCooldown(connectionId) {
  if (!connectionId) return null;
  const entry = cooldowns.get(connectionId);
  if (!entry) return null;
  const remainingMs = entry.until - Date.now();
  if (remainingMs <= 0) {
    cooldowns.delete(connectionId);
    return null;
  }
  return { ...entry, remainingMs };
}

export function isCoolingDown(connectionId) {
  return Boolean(getCooldown(connectionId));
}

/** Earliest moment any of these connections becomes usable again. */
export function earliestCooldownEnd(connectionIds = []) {
  let earliest = null;
  for (const id of connectionIds) {
    const cd = getCooldown(id);
    if (!cd) return 0; // at least one is free
    if (earliest === null || cd.until < earliest) earliest = cd.until;
  }
  return earliest;
}

export function clearCooldown(connectionId) {
  if (!connectionId) return false;
  return cooldowns.delete(connectionId);
}

export function purgeExpiredCooldowns() {
  const now = Date.now();
  let removed = 0;
  for (const [id, entry] of cooldowns.entries()) {
    if (entry.until <= now) {
      cooldowns.delete(id);
      removed++;
    }
  }
  return removed;
}

export function listCooldowns() {
  purgeExpiredCooldowns();
  return [...cooldowns.values()]
    .map((entry) => ({ ...entry, remainingMs: entry.until - Date.now() }))
    .sort((a, b) => a.until - b.until);
}

export function resetCooldowns() {
  cooldowns.clear();
  return 0;
}

export default {
  registerCooldown,
  getCooldown,
  isCoolingDown,
  earliestCooldownEnd,
  clearCooldown,
  purgeExpiredCooldowns,
  listCooldowns,
  resetCooldowns,
};
