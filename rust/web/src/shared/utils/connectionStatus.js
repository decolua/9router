export function getStatusVariant(isActive, effectiveStatus) {
  if (isActive === false) return "default";
  if (effectiveStatus === "active" || effectiveStatus === "success") return "success";
  if (effectiveStatus === "error" || effectiveStatus === "expired" || effectiveStatus === "unavailable") return "error";
  return "default";
}

/**
 * Identify providers that have connections configured, but ALL of them are deactivated (isActive === false).
 * Providers with 0 connections (e.g. keyless local nodes) are NOT considered deactivated.
 * @param {Array<{provider: string, isActive?: boolean}>} connections
 * @returns {Set<string>} Set of deactivated provider IDs
 */
export function getDeactivatedProviderIds(connections) {
  const byProvider = {};
  for (const c of connections || []) {
    if (!c?.provider) continue;
    if (!byProvider[c.provider]) byProvider[c.provider] = { total: 0, active: 0 };
    byProvider[c.provider].total += 1;
    if (c.isActive !== false) byProvider[c.provider].active += 1;
  }
  const deactivated = new Set();
  for (const [provider, stats] of Object.entries(byProvider)) {
    if (stats.total > 0 && stats.active === 0) {
      deactivated.add(provider);
    }
  }
  return deactivated;
}

export function formatProxyAddress(value) {
  if (typeof value !== "string") return "";
  const address = value.trim();
  if (!/^(?:https?|socks(?:4a?|5h?)?):\/\/[^/\\?#\s]/i.test(address) || /[\\\s]/.test(address)) return "";
  // A delimiter before the last @ can make URL parse credentials as the host.
  const userInfoEnd = address.lastIndexOf("@");
  if (userInfoEnd !== -1 && /[/?#@]/.test(address.slice(address.indexOf("://") + 3, userInfoEnd))) return "";
  try {
    const { protocol, host } = new URL(address);
    return host && !host.includes("%") ? `${protocol}//${host}` : "";
  } catch {
    return "";
  }
}
