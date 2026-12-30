// Shim → re-export from new SQLite-based DB layer (src/lib/db/)
export {
  statsEmitter, normalizeServiceKind, trackPendingRequest, getActiveRequests, getActiveProviders, getActiveActivities,
  saveRequestUsage, getUsageHistory, getUsageStats, getKeyUsage, getChartData,
  appendRequestLog, getRecentLogs,
  saveRequestDetail, getRequestDetails, getRequestDetailById,
} from "@/lib/db/index.js";
