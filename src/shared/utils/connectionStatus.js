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

/**
 * Identify providers whose ACTIVE connections are all failing health checks
 * (testStatus === "unavailable"). "unknown" counts as fine — untested is not
 * broken, and false negatives here would hide healthy providers from selectors.
 * Providers with 0 connections are NOT considered unavailable.
 * @param {Array<{provider: string, isActive?: boolean, testStatus?: string}>} connections
 * @returns {Set<string>} Set of provider IDs whose every active connection is unavailable
 */
export function getUnavailableProviderIds(connections) {
  const byProvider = {};
  for (const c of connections || []) {
    if (!c?.provider || c.isActive === false) continue;
    if (!byProvider[c.provider]) byProvider[c.provider] = { total: 0, healthy: 0 };
    byProvider[c.provider].total += 1;
    if (c.testStatus !== "unavailable") byProvider[c.provider].healthy += 1;
  }
  const unavailable = new Set();
  for (const [provider, stats] of Object.entries(byProvider)) {
    if (stats.total > 0 && stats.healthy === 0) {
      unavailable.add(provider);
    }
  }
  return unavailable;
}
