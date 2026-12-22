// Per-API-key usage limit + expiry. Pure helpers shared by the /v1 gate, the
// keys API and the dashboard. Calendar periods follow server local time (same
// as the usage dashboard's day keys); weeks start Monday.
import { KEY_LIMIT_TYPES, KEY_LIMIT_RESETS, KEY_LIMIT_MAX } from "@/shared/constants/apiKeys.js";

const TYPE_VALUES = KEY_LIMIT_TYPES.map((t) => t.value);
const RESET_VALUES = KEY_LIMIT_RESETS.map((r) => r.value);

/** [start, end) of the reset period containing `now`; both null for "never". */
export function limitPeriodBounds(reset, now = new Date()) {
  const y = now.getFullYear(), m = now.getMonth(), d = now.getDate();
  if (reset === "daily") return { start: new Date(y, m, d), end: new Date(y, m, d + 1) };
  if (reset === "weekly") {
    const monday = d - ((now.getDay() + 6) % 7);
    return { start: new Date(y, m, monday), end: new Date(y, m, monday + 7) };
  }
  if (reset === "monthly") return { start: new Date(y, m, 1), end: new Date(y, m + 1, 1) };
  return { start: null, end: null };
}

export function isKeyExpired(key, now = new Date()) {
  return !!key?.expiresAt && new Date(key.expiresAt) <= now;
}

/** Usage figure the limit is measured in, from { cost, tokens }. */
export function usageForLimit(limit, usage) {
  if (!limit) return 0;
  return limit.type === "tokens" ? usage?.tokens || 0 : usage?.cost || 0;
}

/**
 * Limit state for one key, or null when it has neither a limit nor an expiry.
 * `usage` = { cost, tokens } spent in the current period.
 */
export function keyLimitStatus(key, usage, now = new Date()) {
  const limit = key?.limit || null;
  if (!limit && !key?.expiresAt) return null;
  const expired = isKeyExpired(key, now);
  if (!limit) return { expired, expiresAt: key.expiresAt, limit: null };
  const used = usageForLimit(limit, usage);
  const { end } = limitPeriodBounds(limit.reset, now);
  return {
    expired,
    expiresAt: key.expiresAt || null,
    limit,
    used,
    ratio: used / limit.value,
    blocked: used >= limit.value,
    resetsAt: end ? end.toISOString() : null,
  };
}

/** "$3.20" / "1.2M tokens" ("1.2M" with unit: false). */
export function formatLimitAmount(type, n, { unit = true } = {}) {
  const value = Number(n) || 0;
  if (type === "tokens") {
    const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(value);
    return unit ? `${compact} tokens` : compact;
  }
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 }).format(value);
}

function parseLimit(input) {
  if (input === null) return { ok: true, value: null };
  if (typeof input !== "object") return { ok: false, error: "limit must be an object or null" };
  const { type, value, reset } = input;
  if (!TYPE_VALUES.includes(type)) return { ok: false, error: `limit.type must be one of: ${TYPE_VALUES.join(", ")}` };
  if (!RESET_VALUES.includes(reset)) return { ok: false, error: `limit.reset must be one of: ${RESET_VALUES.join(", ")}` };
  const n = Number(value);
  const max = KEY_LIMIT_MAX[type];
  if (!Number.isFinite(n) || n <= 0 || n > max) return { ok: false, error: `Limit must be greater than 0 and at most ${max}` };
  if (type === "tokens" && !Number.isInteger(n)) return { ok: false, error: "Token limit must be a whole number" };
  return { ok: true, value: { type, value: n, reset } };
}

/** Validates `limit` / `expiresAt` from a create/update body. Only present fields are returned. */
export function validateKeyLimitInput(body) {
  const value = {};
  if (body?.limit !== undefined) {
    const parsed = parseLimit(body.limit);
    if (!parsed.ok) return parsed;
    value.limit = parsed.value;
  }
  if (body?.expiresAt !== undefined) {
    if (body.expiresAt === null || body.expiresAt === "") value.expiresAt = null;
    else {
      const date = new Date(body.expiresAt);
      if (typeof body.expiresAt !== "string" || Number.isNaN(date.getTime())) {
        return { ok: false, error: "expiresAt must be a valid date" };
      }
      value.expiresAt = date.toISOString();
    }
  }
  return { ok: true, value };
}
