export const STATUS_FILTER_OPTIONS = [
  { value: "all", label: "All" },
  { value: "active", label: "Active" },
  { value: "inactive", label: "Inactive" },
  { value: "none", label: "No connection" },
];

// noAuth providers (e.g. free proxies) are always usable even though they
// never have a stored connection record, so they never fall into "none".
export function getConnectionStatus(stats, isNoAuth = false) {
  if (isNoAuth) return stats?.allDisabled ? "inactive" : "active";
  if (!stats || stats.total === 0) return "none";
  return stats.allDisabled ? "inactive" : "active";
}

export function matchesStatusFilter(statusFilter, stats, isNoAuth = false) {
  if (statusFilter === "all") return true;
  return getConnectionStatus(stats, isNoAuth) === statusFilter;
}

export function sortProviderCards(cards) {
  const isReady = ({ info, stats }) => !stats.allDisabled && Boolean(info.noAuth || stats.hasActiveConnection);
  return [...cards].sort((a, b) =>
    Number(isReady(b)) - Number(isReady(a)) ||
    (a.info.priority ?? 999) - (b.info.priority ?? 999) ||
    (a.info.name || "").localeCompare(b.info.name || ""),
  );
}
