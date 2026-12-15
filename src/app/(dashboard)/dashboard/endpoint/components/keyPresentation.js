import { formatLimitAmount } from "@/shared/utils/keyLimits.js";
import { KEY_LIMIT_RESETS } from "@/shared/constants/apiKeys.js";
import { normalizeAllowList } from "@/shared/utils/keyAccess.js";

// A deliberately empty restricted list is deny-all. Never refill it from a
// stale allowedModels alias (older servers returned only that alias).
export function keyScope(key) {
  if (key?.access) {
    return { restricted: key.access.restricted, allow: normalizeAllowList(key.access.allow) };
  }
  return {
    restricted: Array.isArray(key?.allowedModels) && key.allowedModels.length > 0,
    allow: normalizeAllowList(key?.allowedModels),
  };
}

// Show one meter, not a stack of overlapping limits. Keep the other amount
// visible and report every reason the server can block requests.
export function keyUsage({ tokenLimit, usedTokens = 0, limitStatus: status }) {
  const totalRatio = tokenLimit > 0 ? usedTokens / tokenLimit : 0;
  const reasons = [];
  if (status?.expired) reasons.push("Expired");
  if (totalRatio >= 1) reasons.push("Total quota reached");
  if (status?.blocked) {
    const period = KEY_LIMIT_RESETS.find((r) => r.value === status.limit?.reset);
    reasons.push(`${period && period.value !== "never" ? period.label : "Usage"} limit reached`);
  }
  const ratio = Math.max(totalRatio, status?.ratio || 0);
  const meter = status?.limit && status.ratio >= totalRatio ? "limit" : tokenLimit > 0 ? "total" : null;
  const percent = ratio >= 1 ? 100 : Math.min(99, Math.round(ratio * 100));
  return { reasons, meter, percent, ratio };
}

export function exactAmount(type, value) {
  if (type === "tokens") return `${value.toLocaleString("en-US")} tokens`;
  return value === Number(value.toFixed(2)) ? formatLimitAmount(type, value) : `$${value}`;
}

// Compact labels can make a near miss look blocked (999,999 / 1M,
// $9.999 / $10). Preserve fractional-cent caps and expand collisions.
export function usageAmounts(type, used, limit) {
  const current = formatLimitAmount(type, used, { unit: false });
  const cap = formatLimitAmount(type, limit, { unit: false });
  const collides = current === cap && used !== limit;
  if (type === "tokens" && collides) {
    return `${used.toLocaleString("en-US")} / ${exactAmount(type, limit)}`;
  }
  if (type === "usd") {
    const exact = collides || (used > 0 && used < 0.01) || limit !== Number(limit.toFixed(2));
    if (exact) return `${exactAmount(type, used)} / ${exactAmount(type, limit)}`;
  }
  return `${current} / ${formatLimitAmount(type, limit)}`;
}
