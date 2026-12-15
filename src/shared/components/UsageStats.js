"use client";

import { memo, useState, useEffect, useMemo, useCallback, useRef } from "react";
import { useSearchParams, useRouter } from "next/navigation";
import { FREE_PROVIDERS, AI_PROVIDERS } from "@/shared/constants/providers";

// Keep providers without serviceKinds (default LLM) or with "llm" in serviceKinds
function isLLMProvider(id) {
  const p = AI_PROVIDERS[id];
  if (!p?.serviceKinds) return true;
  return p.serviceKinds.includes("llm");
}
import Badge from "./Badge";
import Card from "./Card";
import { Skeleton } from "./Loading";
import OverviewCardsBase from "@/app/(dashboard)/dashboard/usage/components/OverviewCards";
import UsageTableBase, { fmt, fmtTime } from "@/app/(dashboard)/dashboard/usage/components/UsageTable";
import dynamic from "next/dynamic";
const TOPOLOGY_SKELETON_NODES = [
  { left: "24%", top: "24%" },
  { left: "76%", top: "24%" },
  { left: "24%", top: "76%" },
  { left: "76%", top: "76%" },
];

function TopologySkeleton() {
  return (
    <div className="relative h-[320px] w-full min-w-0 overflow-hidden rounded-[14px] lg-surface lg-pane-flow sm:h-[480px]">
      <Skeleton className="absolute left-1/2 top-1/2 h-14 w-32 -translate-x-1/2 -translate-y-1/2 rounded-[16px]" />
      {TOPOLOGY_SKELETON_NODES.map((pos, i) => (
        <Skeleton
          key={i}
          className="absolute h-11 w-24 -translate-x-1/2 -translate-y-1/2 rounded-[14px] sm:w-28"
          style={{ left: pos.left, top: pos.top }}
        />
      ))}
    </div>
  );
}

function ChartBarsSkeleton({ height = "h-[180px]", bars = 8 }) {
  const heights = [45, 72, 55, 88, 62, 78, 50, 68];
  return (
    <div className={`flex w-full items-end gap-2 px-2 pb-3 ${height}`}>
      {Array.from({ length: bars }, (_, i) => (
        <Skeleton
          key={i}
          className="flex-1 rounded-[6px]"
          style={{ height: `${heights[i % heights.length]}%` }}
        />
      ))}
    </div>
  );
}

function UsageChartSkeleton() {
  return (
    <Card className="flex min-w-0 flex-col gap-3 p-3 sm:p-4">
      <Skeleton className="h-9 w-48 rounded-full" />
      <ChartBarsSkeleton height="h-[220px]" bars={12} />
    </Card>
  );
}

function BreakdownChartSkeleton() {
  return (
    <Card className="flex min-w-0 flex-col gap-3 p-3 sm:p-4">
      <div className="flex items-center justify-between gap-2">
        <Skeleton className="h-4 w-24" />
        <Skeleton className="h-7 w-24 rounded-full" />
      </div>
      <ChartBarsSkeleton height="h-[180px]" bars={7} />
    </Card>
  );
}

function OverviewCardsSkeleton() {
  return (
    <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-5 sm:gap-4">
      {Array.from({ length: 5 }, (_, i) => (
        <Card key={i} className="flex min-w-0 flex-col items-center gap-2 px-3 py-4 text-center sm:px-4">
          <Skeleton className="h-3 w-24" />
          <Skeleton className="h-6 w-20" />
        </Card>
      ))}
    </div>
  );
}

function RecentRequestsSkeleton() {
  return (
    <Card className="flex min-w-0 flex-col overflow-hidden" padding="sm" style={{ height: 480 }}>
      <div className="shrink-0 border-b border-border px-1 py-2">
        <Skeleton className="h-3 w-28" />
      </div>
      <div className="flex flex-1 flex-col gap-3 p-2">
        {Array.from({ length: 7 }, (_, i) => (
          <div key={i} className="flex items-center gap-2">
            <Skeleton className="size-2 rounded-full" />
            <Skeleton className="h-3 flex-1" />
            <Skeleton className="h-3 w-14" />
            <Skeleton className="h-3 w-10" />
          </div>
        ))}
      </div>
    </Card>
  );
}

function UsageTableSkeleton() {
  return (
    <Card className="overflow-hidden">
      <div className="border-b border-border-subtle px-4 py-3">
        <Skeleton className="h-4 w-44" />
      </div>
      <div className="px-4 py-3">
        {Array.from({ length: 6 }, (_, i) => (
          <div key={i} className="flex items-center gap-3 border-b border-border-subtle py-1.5 last:border-0">
            <Skeleton className="size-6 rounded-full" />
            <Skeleton className="h-3 flex-1" />
            <Skeleton className="h-3 w-20" />
            <Skeleton className="h-3 w-14" />
            <Skeleton className="h-3 w-16" />
          </div>
        ))}
      </div>
    </Card>
  );
}

export function UsageStatsSkeleton() {
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <OverviewCardsSkeleton />
      <div className="grid min-w-0 grid-cols-1 items-stretch gap-2 lg:grid-cols-[minmax(0,2fr)_minmax(280px,1fr)]">
        <TopologySkeleton />
        <RecentRequestsSkeleton />
      </div>
      <UsageChartSkeleton />
      <div className="grid min-w-0 grid-cols-1 gap-2 lg:grid-cols-2">
        <BreakdownChartSkeleton />
        <BreakdownChartSkeleton />
      </div>
      <UsageTableSkeleton />
    </div>
  );
}

export function UsagePageSkeleton() {
  return (
    <div className="flex min-w-0 flex-col gap-6 px-1 sm:px-0">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <Skeleton className="h-9 w-40 rounded-full" />
        <Skeleton className="h-9 w-56 rounded-full" />
      </div>
      <UsageStatsSkeleton />
    </div>
  );
}

// Lazy-load: keeps @xyflow/react and recharts out of the initial bundle
const ProviderTopology = dynamic(() => import("@/app/(dashboard)/dashboard/usage/components/ProviderTopology"), {
  ssr: false,
  loading: () => <TopologySkeleton />,
});
const UsageChart = dynamic(() => import("@/app/(dashboard)/dashboard/usage/components/UsageChart"), {
  ssr: false,
  loading: () => <UsageChartSkeleton />,
});
const ProviderBarChart = dynamic(() => import("@/app/(dashboard)/dashboard/usage/components/ProviderBarChart"), {
  ssr: false,
  loading: () => <BreakdownChartSkeleton />,
});
const TopModelsChart = dynamic(() => import("@/app/(dashboard)/dashboard/usage/components/TopModelsChart"), {
  ssr: false,
  loading: () => <BreakdownChartSkeleton />,
});

const OverviewCards = memo(OverviewCardsBase);
const UsageTable = memo(UsageTableBase);
const MemoProviderTopology = memo(ProviderTopology);
const MemoUsageChart = memo(UsageChart);
const MemoProviderBarChart = memo(ProviderBarChart);
const MemoTopModelsChart = memo(TopModelsChart);

function timeAgo(timestamp) {
  const diff = Math.floor((Date.now() - new Date(timestamp)) / 1000);
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

// Shared one-second clock for all relative timestamps.
const clockSubscribers = new Set();
let clockTimer = null;

function subscribeClock(callback) {
  clockSubscribers.add(callback);
  if (!clockTimer) {
    clockTimer = setInterval(() => {
      clockSubscribers.forEach((fn) => fn());
    }, 1000);
  }
  return () => {
    clockSubscribers.delete(callback);
    if (clockSubscribers.size === 0 && clockTimer) {
      clearInterval(clockTimer);
      clockTimer = null;
    }
  };
}

// Auto-update time display every second without re-rendering parent
function TimeAgo({ timestamp }) {
  const [, setTick] = useState(0);

  useEffect(() => subscribeClock(() => setTick(t => t + 1)), []);

  return <>{timeAgo(timestamp)}</>;
}

function RecentRequests({ requests = [] }) {
  return (
    <Card className="flex min-w-0 flex-col overflow-hidden" padding="sm" style={{ height: 480 }}>
      {/* Header */}
      <div className="px-1 py-2 border-b border-border shrink-0">
        <span className="text-xs font-semibold text-text-muted uppercase tracking-wide">Recent Requests</span>
      </div>

      {!requests.length ? (
        <div className="flex-1 flex items-center justify-center text-text-muted text-sm">No requests yet.</div>
      ) : (
        <div className="flex-1 overflow-y-auto">
          <table className="w-full min-w-[300px] border-collapse text-xs">
            <thead className="sticky top-0 bg-bg z-10">
              <tr className="border-b border-border">
                <th className="py-1.5 text-left font-semibold text-text-muted w-2"></th>
                <th className="py-1.5 text-left font-semibold text-text-muted">Model</th>
                <th className="py-1.5 text-right font-semibold text-text-muted whitespace-nowrap">In / Out</th>
                <th className="py-1.5 text-right font-semibold text-text-muted">When</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/50">
              {requests.map((r, i) => {
                const ok = !r.status || r.status === "ok" || r.status === "success";
                return (
                  <tr key={i} className="hover:bg-surface-2 transition-colors">
                    <td className="py-1.5">
                      <span className={`block w-1.5 h-1.5 rounded-full ${ok ? "bg-success" : "bg-error"}`} />
                    </td>
                    <td className="py-1.5 font-mono truncate max-w-[120px]" title={r.model}>{r.model}</td>
                    <td className="py-1.5 text-right whitespace-nowrap">
                      <span className="text-primary">{fmt(r.promptTokens)}↑</span>
                      {" "}
                      <span className="text-success">{fmt(r.completionTokens)}↓</span>
                    </td>
                    <td className="py-1.5 text-right text-text-muted whitespace-nowrap"><TimeAgo timestamp={r.timestamp} /></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

function sortData(dataMap, pendingMap = {}, sortBy, sortOrder) {
  return Object.entries(dataMap || {})
    .map(([key, data]) => {
      const totalTokens = (data.promptTokens || 0) + (data.completionTokens || 0);
      const totalCost = data.cost || 0;
      // ponytail: cost split is a token-share allocation of the (rate-accurate)
      // server total, not a per-rate recompute. cached is a subset of prompt, so
      // peel it out of the input share. Upgrade to a stored per-component cost
      // breakdown if exact cached-rate cost display is needed.
      const cachedTokens = data.cachedTokens || 0;
      const nonCachedInput = Math.max(0, (data.promptTokens || 0) - cachedTokens);
      const inputCost = totalTokens > 0 ? nonCachedInput * (totalCost / totalTokens) : 0;
      const cachedCost = totalTokens > 0 ? cachedTokens * (totalCost / totalTokens) : 0;
      const outputCost = totalTokens > 0 ? (data.completionTokens || 0) * (totalCost / totalTokens) : 0;
      return { ...data, key, totalTokens, totalCost, inputCost, cachedCost, outputCost, pending: pendingMap[key] || 0 };
    })
    .sort((a, b) => {
      let valA = a[sortBy];
      let valB = b[sortBy];
      if (typeof valA === "string") valA = valA.toLowerCase();
      if (typeof valB === "string") valB = valB.toLowerCase();
      if (valA < valB) return sortOrder === "asc" ? -1 : 1;
      if (valA > valB) return sortOrder === "asc" ? 1 : -1;
      return 0;
    });
}

function getGroupKey(item, keyField) {
  switch (keyField) {
    case "rawModel": return item.rawModel || "Unknown Model";
    case "accountName": return item.accountName || `Account ${item.connectionId?.slice(0, 8)}...` || "Unknown Account";
    case "keyName": return item.apiKeyMasked ? `${item.keyName} (${item.apiKeyMasked})` : item.keyName || "Unknown Key";
    case "endpoint": return item.endpoint || "Unknown Endpoint";
    default: return item[keyField] || "Unknown";
  }
}

function groupDataByKey(data, keyField) {
  if (!Array.isArray(data)) return [];
  const groups = {};
  data.forEach((item) => {
    const gk = getGroupKey(item, keyField);
    if (!groups[gk]) {
      groups[gk] = {
        groupKey: gk,
        summary: { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, totalTokens: 0, cost: 0, inputCost: 0, cachedCost: 0, outputCost: 0, lastUsed: null, pending: 0 },
        items: [],
      };
    }
    const s = groups[gk].summary;
    s.requests += item.requests || 0;
    s.promptTokens += item.promptTokens || 0;
    s.completionTokens += item.completionTokens || 0;
    s.cachedTokens += item.cachedTokens || 0;
    s.totalTokens += item.totalTokens || 0;
    s.cost += item.cost || 0;
    s.inputCost += item.inputCost || 0;
    s.cachedCost += item.cachedCost || 0;
    s.outputCost += item.outputCost || 0;
    s.pending += item.pending || 0;
    if (item.lastUsed && (!s.lastUsed || new Date(item.lastUsed) > new Date(s.lastUsed))) {
      s.lastUsed = item.lastUsed;
    }
    groups[gk].items.push(item);
  });
  return Object.values(groups);
}

const MODEL_COLUMNS = [
  { field: "rawModel", label: "Model" },
  { field: "provider", label: "Provider" },
  { field: "requests", label: "Requests", align: "right" },
  { field: "lastUsed", label: "Last", align: "right" },
];

const ACCOUNT_COLUMNS = [
  { field: "rawModel", label: "Model" },
  { field: "provider", label: "Provider" },
  { field: "accountName", label: "Account" },
  { field: "requests", label: "Requests", align: "right" },
  { field: "lastUsed", label: "Last", align: "right" },
];

const API_KEY_COLUMNS = [
  { field: "keyName", label: "API Key Name" },
  { field: "rawModel", label: "Model" },
  { field: "provider", label: "Provider" },
  { field: "requests", label: "Requests", align: "right" },
  { field: "lastUsed", label: "Last", align: "right" },
];

const ENDPOINT_COLUMNS = [
  { field: "endpoint", label: "Endpoint" },
  { field: "rawModel", label: "Model" },
  { field: "provider", label: "Provider" },
  { field: "requests", label: "Requests", align: "right" },
  { field: "lastUsed", label: "Last", align: "right" },
];

const MIN_ACTIVITY_FLASH_MS = 120;

const TABLE_OPTIONS = [
  { value: "model", label: "Usage by Model" },
  { value: "account", label: "Usage by Account" },
  { value: "apiKey", label: "Usage by API Key" },
  { value: "endpoint", label: "Usage by Endpoint" },
];

const PERIODS = [
  { value: "today", label: "Today" },
  { value: "24h", label: "24h" },
  { value: "7d", label: "7D" },
  { value: "30d", label: "30D" },
  { value: "60d", label: "60D" },
  { value: "all", label: "All" },
];

export default function UsageStats({ period: periodProp, setPeriod: setPeriodProp, hidePeriodSelector = false } = {}) {
  const router = useRouter();
  const searchParams = useSearchParams();

  const sortBy = searchParams.get("sortBy") || "rawModel";
  const sortOrder = searchParams.get("sortOrder") || "asc";

  const [periodStats, setPeriodStats] = useState(null);
  const [liveStats, setLiveStats] = useState(null);
  const [activeProviders, setActiveProviders] = useState([]);
  // Keep period data stable so live pending/recent updates do not recompute tables and charts.
  const stats = periodStats;
  const [loading, setLoading] = useState(true);
  const [fetching, setFetching] = useState(false);
  const [tableView, setTableView] = useState("model");
  const [viewMode, setViewMode] = useState("costs");
  const [providers, setProviders] = useState([]);
  const [periodLocal, setPeriodLocal] = useState("today");
  const isInitialLoad = useRef(true);
  const period = periodProp ?? periodLocal;
  const setPeriod = setPeriodProp ?? setPeriodLocal;

  // Fetch connected providers once, deduplicate by provider type
  // Always include noAuth free providers (e.g. opencode) regardless of connections
  useEffect(() => {
    Promise.all([
      fetch("/api/providers").then((r) => r.ok ? r.json() : null),
      fetch("/api/provider-nodes").then((r) => r.ok ? r.json() : null),
    ])
      .then(([d, nodesData]) => {
        // Build node name lookup for custom providers
        const nodeNameMap = {};
        for (const node of (nodesData?.nodes || [])) {
          nodeNameMap[node.id] = node.name;
        }
        const seen = new Set();
        const unique = (d?.connections || []).filter((c) => {
          if (c.isActive === false) return false;
          if (!isLLMProvider(c.provider)) return false;
          if (AI_PROVIDERS[c.provider]?.hidden) return false;
          if (seen.has(c.provider)) return false;
          seen.add(c.provider);
          return true;
        }).map((c) => ({
          ...c,
          nodeName: nodeNameMap[c.provider] || null,
        }));
        const noAuthProviders = Object.values(FREE_PROVIDERS)
          .filter((p) => p.noAuth && !p.hidden && !seen.has(p.id) && isLLMProvider(p.id))
          .map((p) => ({ provider: p.id, name: p.name }));
        setProviders([...unique, ...noAuthProviders]);
      })
      .catch(() => {});
  }, []);

  // Fetch filtered stats via REST when period changes
  useEffect(() => {
    // First load: show full spinner; subsequent: show subtle fetching indicator
    if (isInitialLoad.current) {
      isInitialLoad.current = false;
      setLoading(true);
    } else {
      setFetching(true);
    }

    fetch(`/api/usage/stats?period=${period}`)
      .then((r) => r.ok ? r.json() : null)
      .then((data) => {
        if (data) {
          setPeriodStats(data);
        }
      })
      .catch(() => {})
      .finally(() => {
        setLoading(false);
        setFetching(false);
      });
  }, [period]);

  // Keep live activity independent of slower period requests.
  useEffect(() => {
    const es = new EventSource("/api/usage/stream");
    const visibleUntil = new Map();
    let timer;
    let frameId = 0;
    let queued = null;
    let lastPendingKey = null;
    let lastRecentKey = null;
    let lastErrorProvider = null;

    const applyLive = () => {
      frameId = 0;
      const data = queued;
      queued = null;
      if (!data) return;

      const pendingKey = JSON.stringify(data.pending ?? {});
      const recentKey = JSON.stringify(data.recentRequests ?? []);
      const errorProvider = data.errorProvider ?? "";
      const patch = {};
      if (pendingKey !== lastPendingKey) {
        lastPendingKey = pendingKey;
        patch.pending = data.pending;
      }
      if (recentKey !== lastRecentKey) {
        lastRecentKey = recentKey;
        patch.recentRequests = data.recentRequests;
      }
      if (errorProvider !== lastErrorProvider) {
        lastErrorProvider = errorProvider;
        patch.errorProvider = errorProvider;
      }
      if (Object.keys(patch).length === 0) return;
      setLiveStats((prev) => ({ ...(prev || {}), ...patch }));
    };

    // Let a start and stop delivered in the same paint produce one short flash.
    const showActivity = (active) => {
      clearTimeout(timer);
      const now = performance.now();
      let next = Infinity;
      for (const id of active) {
        if (!visibleUntil.has(id)) visibleUntil.set(id, now + MIN_ACTIVITY_FLASH_MS);
      }
      for (const [id, until] of visibleUntil) {
        if (active.has(id)) continue;
        if (until <= now) visibleUntil.delete(id);
        else next = Math.min(next, until);
      }
      setActiveProviders([...visibleUntil.keys()]);
      if (next < Infinity) timer = setTimeout(() => showActivity(active), next - now);
    };

    es.addEventListener("activity", (event) => {
      try {
        const providers = JSON.parse(event.data);
        if (Array.isArray(providers) && providers.every((id) => typeof id === "string")) {
          showActivity(new Set(providers));
        }
      } catch (err) {
        console.error("[SSE CLIENT] Invalid activity:", err);
      }
    });

    es.onmessage = (e) => {
      try {
        queued = JSON.parse(e.data);
        if (!frameId) frameId = requestAnimationFrame(applyLive);
      } catch (err) {
        console.error("[SSE CLIENT] parse error:", err);
      }
    };

    es.onerror = () => {
      clearTimeout(timer);
      if (frameId) {
        cancelAnimationFrame(frameId);
        frameId = 0;
      }
      queued = null;
      visibleUntil.clear();
      setActiveProviders([]);
      lastPendingKey = "{}";
      lastErrorProvider = "";
      setLiveStats((prev) => ({ ...(prev || {}), pending: {}, errorProvider: "" }));
    };

    return () => {
      clearTimeout(timer);
      if (frameId) cancelAnimationFrame(frameId);
      es.close();
    };
  }, []);

  const toggleSort = useCallback((tableType, field) => {
    const params = new URLSearchParams(searchParams.toString());
    if (params.get("sortBy") === field) {
      params.set("sortOrder", params.get("sortOrder") === "asc" ? "desc" : "asc");
    } else {
      params.set("sortBy", field);
      params.set("sortOrder", "asc");
    }
    router.replace(`?${params.toString()}`, { scroll: false });
  }, [searchParams, router]);

  // Compute active table data
  const activeTableConfig = useMemo(() => {
    if (!stats) return null;
    switch (tableView) {
      case "model": {
        const pendingMap = liveStats?.pending?.byModel || stats.pending?.byModel || {};
        return {
          columns: MODEL_COLUMNS,
          groupedData: groupDataByKey(sortData(stats.byModel, pendingMap, sortBy, sortOrder), "rawModel"),
          storageKey: "usage-stats:expanded-models",
          emptyMessage: "No usage recorded yet.",
          renderSummaryCells: (group) => (
            <>
              <td className="px-3 py-2.5 text-text-muted">—</td>
              <td className="px-3 py-2.5 text-right">{fmt(group.summary.requests)}</td>
              <td className="px-3 py-2.5 text-right text-text-muted whitespace-nowrap">{fmtTime(group.summary.lastUsed)}</td>
            </>
          ),
          renderDetailCells: (item) => (
            <>
              <td title={item.rawModel} className={`px-3 py-2.5 font-medium transition-colors ${item.pending > 0 ? "text-primary" : ""}`}>{item.rawModel}</td>
              <td className="px-3 py-2.5"><Badge variant={item.pending > 0 ? "primary" : "neutral"} size="sm">{item.provider}</Badge></td>
              <td className="px-3 py-2.5 text-right">{fmt(item.requests)}</td>
              <td className="px-3 py-2.5 text-right text-text-muted whitespace-nowrap">{fmtTime(item.lastUsed)}</td>
            </>
          ),
        };
      }
      case "account": {
        const pendingMap = {};
        const accountPending = liveStats?.pending?.byAccount || stats.pending?.byAccount;
        if (accountPending) {
          Object.entries(stats.byAccount || {}).forEach(([accountKey, data]) => {
            const connPending = accountPending[data.connectionId];
            if (connPending) {
              const modelKey = data.provider ? `${data.rawModel} (${data.provider})` : data.rawModel;
              pendingMap[accountKey] = connPending[modelKey] || 0;
            }
          });
        }
        return {
          columns: ACCOUNT_COLUMNS,
          groupedData: groupDataByKey(sortData(stats.byAccount, pendingMap, sortBy, sortOrder), "accountName"),
          storageKey: "usage-stats:expanded-accounts",
          emptyMessage: "No account-specific usage recorded yet.",
          renderSummaryCells: (group) => (
            <>
              <td className="px-3 py-2.5 text-text-muted">—</td>
              <td className="px-3 py-2.5 text-text-muted">—</td>
              <td className="px-3 py-2.5 text-right">{fmt(group.summary.requests)}</td>
              <td className="px-3 py-2.5 text-right text-text-muted whitespace-nowrap">{fmtTime(group.summary.lastUsed)}</td>
            </>
          ),
          renderDetailCells: (item) => (
            <>
              <td title={item.accountName || `Account ${item.connectionId?.slice(0, 8)}...`} className={`px-3 py-2.5 font-medium transition-colors ${item.pending > 0 ? "text-primary" : ""}`}>{item.accountName || `Account ${item.connectionId?.slice(0, 8)}...`}</td>
              <td title={item.rawModel} className={`px-3 py-2.5 font-medium transition-colors ${item.pending > 0 ? "text-primary" : ""}`}>{item.rawModel}</td>
              <td className="px-3 py-2.5"><Badge variant={item.pending > 0 ? "primary" : "neutral"} size="sm">{item.provider}</Badge></td>
              <td className="px-3 py-2.5 text-right">{fmt(item.requests)}</td>
              <td className="px-3 py-2.5 text-right text-text-muted whitespace-nowrap">{fmtTime(item.lastUsed)}</td>
            </>
          ),
        };
      }
      case "apiKey": {
        return {
          columns: API_KEY_COLUMNS,
          groupedData: groupDataByKey(sortData(stats.byApiKey, {}, sortBy, sortOrder), "keyName"),
          storageKey: "usage-stats:expanded-apikeys",
          emptyMessage: "No API key usage recorded yet.",
          renderSummaryCells: (group) => (
            <>
              <td className="px-3 py-2.5 text-text-muted">—</td>
              <td className="px-3 py-2.5 text-text-muted">—</td>
              <td className="px-3 py-2.5 text-right">{fmt(group.summary.requests)}</td>
              <td className="px-3 py-2.5 text-right text-text-muted whitespace-nowrap">{fmtTime(group.summary.lastUsed)}</td>
            </>
          ),
          renderDetailCells: (item) => (
            <>
              <td title={item.apiKeyMasked || item.keyName} className="px-3 py-2.5 font-medium font-mono text-xs">{item.apiKeyMasked || item.keyName}</td>
              <td title={item.rawModel} className="px-3 py-2.5">{item.rawModel}</td>
              <td className="px-3 py-2.5"><Badge variant="neutral" size="sm">{item.provider}</Badge></td>
              <td className="px-3 py-2.5 text-right">{fmt(item.requests)}</td>
              <td className="px-3 py-2.5 text-right text-text-muted whitespace-nowrap">{fmtTime(item.lastUsed)}</td>
            </>
          ),
        };
      }
      case "endpoint":
      default: {
        return {
          columns: ENDPOINT_COLUMNS,
          groupedData: groupDataByKey(sortData(stats.byEndpoint, {}, sortBy, sortOrder), "endpoint"),
          storageKey: "usage-stats:expanded-endpoints",
          emptyMessage: "No endpoint usage recorded yet.",
          renderSummaryCells: (group) => (
            <>
              <td className="px-3 py-2.5 text-text-muted">—</td>
              <td className="px-3 py-2.5 text-text-muted">—</td>
              <td className="px-3 py-2.5 text-right">{fmt(group.summary.requests)}</td>
              <td className="px-3 py-2.5 text-right text-text-muted whitespace-nowrap">{fmtTime(group.summary.lastUsed)}</td>
            </>
          ),
          renderDetailCells: (item) => (
            <>
              <td title={item.endpoint} className="px-3 py-2.5 font-medium font-mono text-sm">{item.endpoint}</td>
              <td title={item.rawModel} className="px-3 py-2.5">{item.rawModel}</td>
              <td className="px-3 py-2.5"><Badge variant="neutral" size="sm">{item.provider}</Badge></td>
              <td className="px-3 py-2.5 text-right">{fmt(item.requests)}</td>
              <td className="px-3 py-2.5 text-right text-text-muted whitespace-nowrap">{fmtTime(item.lastUsed)}</td>
            </>
          ),
        };
      }
    }
  }, [stats, liveStats?.pending, tableView, sortBy, sortOrder]);

  const livePanel = (
    <div className="grid min-w-0 grid-cols-1 items-stretch gap-2 lg:grid-cols-[minmax(0,2fr)_minmax(280px,1fr)]">
      <MemoProviderTopology
        providers={providers}
        activeProviders={activeProviders}
        errorProvider={liveStats?.errorProvider ?? periodStats?.errorProvider ?? ""}
      />
      <RecentRequests requests={liveStats?.recentRequests ?? periodStats?.recentRequests ?? []} />
    </div>
  );

  if (loading && !stats) {
    return <UsageStatsSkeleton />;
  }

  if (!stats && !loading) {
    return (
      <div className="flex min-w-0 flex-col gap-6">
        <div className="text-text-muted">Failed to load usage statistics.</div>
        {livePanel}
      </div>
    );
  }

  const spinner = (
    <div className="flex items-center justify-center py-12 text-text-muted">
      <span className="material-symbols-outlined text-[32px] animate-spin">progress_activity</span>
    </div>
  );

  return (
    <div className="flex min-w-0 flex-col gap-6">
      {/* Period selector (hidden when controlled by parent) */}
      {!hidePeriodSelector && (
        <div className="flex w-full items-center gap-2 sm:w-auto sm:self-end">
          <div className="grid flex-1 grid-cols-6 items-center gap-1 rounded-full lg-inset p-1 sm:flex sm:flex-none">
            {PERIODS.map((p) => (
              <button
                key={p.value}
                onClick={() => setPeriod(p.value)}
                disabled={fetching}
                className={`rounded-full px-3 py-1 text-sm font-medium transition-colors ${period === p.value ? "bg-[#e56a4a] text-white shadow-sm" : "text-text-muted hover:bg-surface-2 hover:text-text-main"}`}
              >
                {p.label}
              </button>
            ))}
          </div>
          {fetching && (
            <span className="material-symbols-outlined text-[16px] text-text-muted animate-spin">progress_activity</span>
          )}
        </div>
      )}

      {/* Overview cards */}
      {loading ? spinner : <OverviewCards stats={stats} />}

      {/* Provider topology + Recent Requests */}
      {loading && !providers.length ? spinner : livePanel}

      {/* Token / Cost chart - sync period */}
      {loading ? spinner : <MemoUsageChart period={period} />}

      {/* Provider and model breakdown charts */}
      {!loading && (stats.byProvider || stats.byModel) && (
        <div className="grid min-w-0 grid-cols-1 gap-2 lg:grid-cols-2">
          <MemoProviderBarChart byProvider={stats.byProvider} />
          <MemoTopModelsChart byModel={stats.byModel} />
        </div>
      )}

      {/* Table with dropdown selector */}
      <div className="flex flex-col gap-3">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <select
            value={tableView}
            onChange={(e) => setTableView(e.target.value)}
            className="h-9 w-full cursor-pointer rounded-full px-3 text-sm font-medium text-text-main lg-inset outline-none transition-colors hover:bg-black/5 focus:ring-2 focus:ring-primary/30 dark:hover:bg-white/10 sm:w-auto"
          >
            {TABLE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>
          <div className="grid grid-cols-2 items-center gap-1 rounded-full lg-inset p-1 sm:flex">
            <button
              onClick={() => setViewMode("costs")}
              className={`px-3 py-1 rounded-full text-sm font-medium transition-colors ${viewMode === "costs" ? "bg-primary text-white shadow-sm" : "text-text-muted hover:text-text-main hover:bg-surface-2"}`}
            >
              Costs
            </button>
            <button
              onClick={() => setViewMode("tokens")}
              className={`px-3 py-1 rounded-full text-sm font-medium transition-colors ${viewMode === "tokens" ? "bg-primary text-white shadow-sm" : "text-text-muted hover:text-text-main hover:bg-surface-2"}`}
            >
              Tokens
            </button>
          </div>
        </div>
        {loading ? spinner : activeTableConfig && (
          <UsageTable
            title=""
            columns={activeTableConfig.columns}
            groupedData={activeTableConfig.groupedData}
            tableType={tableView}
            sortBy={sortBy}
            sortOrder={sortOrder}
            onToggleSort={toggleSort}
            viewMode={viewMode}
            storageKey={activeTableConfig.storageKey}
            renderSummaryCells={activeTableConfig.renderSummaryCells}
            renderDetailCells={activeTableConfig.renderDetailCells}
            emptyMessage={activeTableConfig.emptyMessage}
          />
        )}
      </div>
    </div>
  );
}
