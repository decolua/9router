import { getProviderAlias, resolveProviderId } from "@/shared/constants/providers.js";

/**
 * Normalize a disabled-providers list into a canonical, deduplicated, sorted
 * array of provider IDs (resolving aliases such as "oc" -> "opencode").
 *
 * @param {unknown} list
 * @returns {string[]}
 */
export function normalizeDisabledProviders(list) {
  if (!Array.isArray(list)) return [];
  const normalized = new Set();
  for (const raw of list) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    normalized.add(resolveProviderId(trimmed));
  }
  return Array.from(normalized).sort();
}

/**
 * Determine whether a provider is disabled via canonical `settings.disabledProviders`
 * or legacy `disabledModels["*"]` wildcard entries (keyed by provider ID or alias).
 *
 * @param {string} providerId
 * @param {{ disabledProviders?: string[], disabledModels?: Record<string, string[]> | null }} [availability]
 * @returns {boolean}
 */
export function isProviderDisabled(providerId, { disabledProviders = [], disabledModels = null } = {}) {
  if (typeof providerId !== "string") return false;
  const trimmed = providerId.trim();
  if (!trimmed) return false;

  const canonicalId = resolveProviderId(trimmed);
  const alias = getProviderAlias(canonicalId);

  if (Array.isArray(disabledProviders)) {
    for (const entry of disabledProviders) {
      if (typeof entry !== "string") continue;
      const entryTrimmed = entry.trim();
      if (entryTrimmed && resolveProviderId(entryTrimmed) === canonicalId) {
        return true;
      }
    }
  }

  if (disabledModels && typeof disabledModels === "object") {
    const keys = new Set([trimmed, canonicalId, alias].filter(Boolean));
    for (const key of keys) {
      if (Array.isArray(disabledModels[key]) && disabledModels[key].includes("*")) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Immutably update `disabledProviders` when toggling a provider enabled (`true`)
 * or disabled (`false`). If `enabled` is omitted, flips the current membership.
 *
 * @param {string[]} disabledProviders
 * @param {string} providerId
 * @param {boolean} [enabled]
 * @returns {string[]}
 */
export function toggleDisabledProvider(disabledProviders, providerId, enabled) {
  const next = new Set(normalizeDisabledProviders(disabledProviders));
  if (typeof providerId !== "string" || !providerId.trim()) {
    return Array.from(next).sort();
  }
  const canonicalId = resolveProviderId(providerId.trim());
  const shouldEnable = typeof enabled === "boolean" ? enabled : next.has(canonicalId);
  if (shouldEnable) {
    next.delete(canonicalId);
  } else {
    next.add(canonicalId);
  }
  return Array.from(next).sort();
}

/**
 * Filter a list of `noAuth` provider IDs down to those currently enabled.
 *
 * @param {string[]} providerIds
 * @param {{ disabledProviders?: string[], disabledModels?: Record<string, string[]> | null }} [availability]
 * @returns {string[]}
 */
export function filterEnabledNoAuthProviderIds(providerIds, availability = {}) {
  if (!Array.isArray(providerIds)) return [];
  return providerIds.filter(
    (id) => typeof id === "string" && id.trim() && !isProviderDisabled(id, availability)
  );
}
