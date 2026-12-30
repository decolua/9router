"use client";

import { memo, useState, useEffect, useMemo, useCallback, useRef } from "react";
import { useSearchParams, useRouter } from "next/navigation";
import { AI_PROVIDERS } from "@/shared/constants/providers";
import { normalizeServiceKind } from "@/app/(dashboard)/dashboard/usage/components/serviceKindIcons";

export const GRAPH_SERVICE_KINDS = new Set(["llm", "embedding", "systemone"]);

// Keep providers without serviceKinds (default LLM) or matching GRAPH_SERVICE_KINDS
export function isGraphProvider(id) {
  const p = AI_PROVIDERS[id];
  if (!p?.serviceKinds) return true;
  return p.serviceKinds.some((kind) => GRAPH_SERVICE_KINDS.has(kind));
}

export function buildGraphProviders({ connections = [], nodes = [] } = {}) {
  const nodeNameMap = {};
  for (const node of (nodes || [])) {
    if (node?.id) nodeNameMap[node.id] = node.name;
  }
  const seen = new Set();
  const unique = (connections || [])
    .filter((c) => {
      if (!c?.provider || c.isActive === false) return false;
      if (!isGraphProvider(c.provider)) return false;
      if (AI_PROVIDERS[c.provider]?.hidden) return false;
      if (seen.has(c.provider)) return false;
      seen.add(c.provider);
      return true;
    })
    .map((c) => ({
      ...c,
      nodeName: nodeNameMap[c.provider] || null,
    }));
  const noAuthProviders = Object.values(AI_PROVIDERS)
    .filter((p) => p.noAuth && !p.hidden && !seen.has(p.id) && isGraphProvider(p.id))
    .map((p) => ({ provider: p.id, name: p.name }));
  return [...unique, ...noAuthProviders];
}
import Badge from "./Badge";
import Card from "./Card";
import { Skeleton } from "./Loading";
import OverviewCardsBase from "@/app/(dashboard)/dashboard/usage/components/OverviewCards";
import UsageTableBase, { fmt, fmtTime } from "@/app/(dashboard)/dashboard/usage/components/UsageTable";
import { buildUsageGroups } from "@/shared/utils/usageGrouping";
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

export const MIN_ACTIVITY_FLASH_MS = 2500;

export function normalizeActivityPayload(raw) {
  if (!raw || (typeof raw !== "object")) return [];
  const iterable = raw instanceof Set || Array.isArray(raw) ? raw : null;
  if (!iterable) return [];

  const deduped = new Map();
  for (const entry of iterable) {
    if (typeof entry === "string") {
      const provider = entry.trim();
      if (!provider) continue;
      const key = `${provider.toLowerCase()}|llm|`;
      if (!deduped.has(key)) {
        deduped.set(key, { provider, model: "", serviceKind: "llm", count: 1 });
      }
      continue;
    }
    if (entry && typeof entry === "object" && typeof entry.provider === "string") {
      const provider = entry.provider.trim();
      if (!provider) continue;
      const serviceKind = normalizeServiceKind(entry.serviceKind);
      const model = typeof entry.model === "string" ? entry.model : "";
      const count = Number.isFinite(entry.count) && entry.count > 0 ? Math.floor(entry.count) : 1;
      const key = `${provider.toLowerCase()}|${serviceKind}|${model}`;
      const prev = deduped.get(key);
      if (prev) {
        prev.count += count;
      } else {
        deduped.set(key, { provider, model, serviceKind, count });
      }
    }
  }
  return [...deduped.values()];
}

export function createActivityFlashController({
  onChange,
  flashMs = MIN_ACTIVITY_FLASH_MS,
  nowFn = () => performance.now(),
} = {}) {
  const visibleUntil = new Map();
  const entries = new Map();
  let currentActiveKeys = new Set();
  let timer = null;

  const flush = (now) => {
    clearTimeout(timer);
    timer = null;
    let next = Infinity;
    for (const [key, entry] of entries) {
      if (currentActiveKeys.has(key)) continue;
      if (entry.visibleUntil <= now) {
        entries.delete(key);
        visibleUntil.delete(key);
      } else {
        next = Math.min(next, entry.visibleUntil);
      }
    }
    onChange?.(
      [...entries.values()].map(({ provider, model, serviceKind, count }) => ({
        provider,
        model,
        serviceKind,
        count,
      }))
    );
    if (next < Infinity) {
      timer = setTimeout(() => flush(nowFn()), Math.max(0, next - now));
    }
  };

  const showActivity = (activeInput) => {
    const normalized = normalizeActivityPayload(activeInput);
    const now = nowFn();
    const nextActiveKeys = new Set();
    for (const item of normalized) {
      const key = `${item.provider.toLowerCase()}|${item.serviceKind}|${item.model}`;
      nextActiveKeys.add(key);
      const prev = entries.get(key);
      const until = Math.max(prev?.visibleUntil || 0, now + flashMs);
      entries.set(key, {
        provider: item.provider,
        model: item.model,
        serviceKind: item.serviceKind,
        count: item.count,
        visibleUntil: until,
      });
      visibleUntil.set(key, until);
    }
    currentActiveKeys = nextActiveKeys;
    flush(now);
  };

  const clear = () => {
    clearTimeout(timer);
    timer = null;
    currentActiveKeys = new Set();
    entries.clear();
    visibleUntil.clear();
  };

  return { showActivity, clear, visibleUntil };
}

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
  const [activeActivities, setActiveActivities] = useState([]);
  const activeProviders = useMemo(
    () => [...new Set(activeActivities.map((a) => a.provider))],
    [activeActivities]
  );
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
  // Always include non-hidden noAuth providers matching GRAPH_SERVICE_KINDS
  useEffect(() => {
    Promise.all([
      fetch("/api/providers").then((r) => r.ok ? r.json() : null),
      fetch("/api/provider-nodes").then((r) => r.ok ? r.json() : null),
    ])
      .then(([d, nodesData]) => {
        setProviders(
          buildGraphProviders({
            connections: d?.connections || [],
            nodes: nodesData?.nodes || [],
          })
        );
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
    const flash = createActivityFlashController({ onChange: setActiveActivities });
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

    es.addEventListener("activity", (event) => {
      try {
        const payload = JSON.parse(event.data);
        if (Array.isArray(payload)) {
          flash.showActivity(payload);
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
      flash.clear();
      if (frameId) {
        cancelAnimationFrame(frameId);
        frameId = 0;
      }
      queued = null;
      setActiveActivities([]);
      lastPendingKey = "{}";
      lastErrorProvider = "";
      setLiveStats((prev) => ({ ...(prev || {}), pending: {}, errorProvider: "" }));
    };

    return () => {
      flash.clear();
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
          groupedData: buildUsageGroups(stats.byModel, pendingMap, sortBy, sortOrder, "rawModel"),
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
          groupedData: buildUsageGroups(stats.byAccount, pendingMap, sortBy, sortOrder, "accountName"),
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
          groupedData: buildUsageGroups(stats.byApiKey, {}, sortBy, sortOrder, "keyName"),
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
          groupedData: buildUsageGroups(stats.byEndpoint, {}, sortBy, sortOrder, "endpoint"),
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
        activeActivities={activeActivities}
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
