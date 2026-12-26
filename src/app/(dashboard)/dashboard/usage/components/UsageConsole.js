"use client";

import { useEffect, useState } from "react";
import dynamic from "next/dynamic";
import ProviderGraph from "./ProviderGraph";
import { FREE_PROVIDERS, AI_PROVIDERS } from "@/shared/constants/providers";

const UsageChart = dynamic(() => import("./UsageChart"), { ssr: false });
const ModelLeaderboardTab = dynamic(() => import("./ModelLeaderboardTab"), { ssr: false });
const TokenSavingsTab = dynamic(() => import("./TokenSavingsTab"), { ssr: false });
const InsightsTab = dynamic(() => import("./InsightsTab"), { ssr: false });
const ErrorClassificationTab = dynamic(() => import("./ErrorClassificationTab"), { ssr: false });
const RequestDetailsTab = dynamic(() => import("./RequestDetailsTab"), { ssr: false });
const RequestLogger = dynamic(() => import("@/shared/components/RequestLogger"), { ssr: false });

const PERIODS = [
  { value: "today", label: "Today" },
  { value: "24h", label: "24h" },
  { value: "7d", label: "7D" },
  { value: "30d", label: "30D" },
  { value: "60d", label: "60D" },
  { value: "all", label: "All" },
];

const TABS = [
  { id: "signal", label: "Signal", icon: "monitoring", title: "Timeline and provider universe", hint: "Request volume by day alongside the connected providers orbiting 9Router." },
  { id: "leaderboard", label: "Leaderboard", icon: "leaderboard", title: "Leaderboard", hint: "Models ranked by traffic and spend in this period." },
  { id: "savings", label: "Savings", icon: "savings", title: "Savings", hint: "Prompt cache hits and estimated token savings measured across the selected period." },
  { id: "insights", label: "Insights", icon: "insights", title: "Insights", hint: "Spend forecast, cache hit rate and error density across the selected time window." },
  { id: "errors", label: "Errors", icon: "error_outline", title: "Errors", hint: "Failure classes recorded in this period." },
  { id: "details", label: "Details", icon: "receipt_long", title: "Request details", hint: "Individual calls with payload inspection and replay." },
  { id: "logs", label: "Logs", icon: "terminal", title: "Logs", hint: "Recent request stream across the instance." },
];

function compact(n) {
  const v = Number(n) || 0;
  if (v >= 1e9) return `${(v / 1e9).toFixed(1)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}k`;
  return String(v);
}

function usd(n) {
  const v = Number(n) || 0;
  return v < 0.01 && v > 0 ? `$${v.toFixed(4)}` : `$${v.toFixed(2)}`;
}

// One clean view at a time: period controls and four KPI cards on top,
// a horizontal section switcher below, then a single framed section body.
export default function UsageConsole({ period, setPeriod }) {
  const [tab, setTab] = useState("signal");
  const [stats, setStats] = useState(null);
  const [successRate, setSuccessRate] = useState("n/a");
  const [providers, setProviders] = useState([]);

  useEffect(() => {
    let alive = true;
    Promise.all([
      fetch(`/api/usage/stats?period=${period}`, { cache: "no-store" }).then((r) => r.ok ? r.json() : null),
      fetch(`/api/usage/leaderboard?period=${period}`, { cache: "no-store" }).then((r) => r.ok ? r.json() : null),
    ]).then(([d, lb]) => {
      if (!alive) return;
      setStats(d);
      const row = Array.isArray(lb?.leaderboard) ? lb.leaderboard[0] : (Array.isArray(lb) ? lb[0] : null);
      setSuccessRate(row?.successRate != null ? `${Math.round(Number(row.successRate))}%` : "n/a");
    }).catch(() => {});
    return () => { alive = false; };
  }, [period]);

  useEffect(() => {
    let alive = true;
    const isLLM = (id) => {
      const p = AI_PROVIDERS[id];
      return !p?.serviceKinds || p.serviceKinds.includes("llm");
    };
    Promise.all([
      fetch("/api/providers", { cache: "no-store" }).then((r) => r.ok ? r.json() : null),
      fetch("/api/usage/stats?period=all", { cache: "no-store" }).then((r) => r.ok ? r.json() : null),
    ]).then(([d, allStats]) => {
      if (!alive) return;
      const used = new Set(Object.keys(allStats?.byProvider || {}));
      const seen = new Set();
      const list = (d?.connections || []).filter((c) => {
        if (c.isActive === false || !isLLM(c.provider) || seen.has(c.provider)) return false;
        seen.add(c.provider);
        return true;
      }).map((c) => ({ id: c.provider, name: AI_PROVIDERS[c.provider]?.name || FREE_PROVIDERS[c.provider]?.name || c.provider }));
      for (const p of Object.values(FREE_PROVIDERS)) {
        if (p.noAuth && isLLM(p.id) && !seen.has(p.id) && used.has(p.id)) {
          seen.add(p.id);
          list.push({ id: p.id, name: p.name });
        }
      }
      setProviders(list);
    }).catch(() => {});
    return () => { alive = false; };
  }, []);

  const totalTokens = (stats?.totalPromptTokens || 0) + (stats?.totalCompletionTokens || 0);
  const readouts = [
    { label: "Requests", value: compact(stats?.totalRequests ?? 0), tone: "yellow" },
    { label: "Tokens", value: compact(totalTokens), tone: "mint" },
    { label: "Spend", value: usd(stats?.totalCost), tone: "sky" },
    { label: "Success", value: successRate, tone: "lilac" },
  ];
  const active = TABS.find((t) => t.id === tab) || TABS[0];

  return (
    <div className="uc-console">
      <div className="uc-toolbar">
        <div className="uc-period" role="group" aria-label="Reporting period">
          {PERIODS.map((p) => (
            <button
              key={p.value}
              type="button"
              className={period === p.value ? "is-on" : undefined}
              onClick={() => setPeriod(p.value)}
            >
              {p.label}
            </button>
          ))}
        </div>
      </div>

      <div className="uc-readouts">
        {readouts.map((r) => (
          <div key={r.label} className={`uc-readout is-${r.tone}`}>
            <span className="uc-readout-label">{r.label}</span>
            <strong>{r.value}</strong>
          </div>
        ))}
      </div>

      <nav className="uc-tabs" role="tablist" aria-label="Usage sections">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            className={`uc-tab ${tab === t.id ? "is-active" : ""}`}
            onClick={() => setTab(t.id)}
          >
            <span className="material-symbols-outlined">{t.icon}</span>
            {t.label}
          </button>
        ))}
      </nav>

      <section className="uc-section" role="tabpanel" aria-label={active.title}>
        <header className="uc-section-head">
          <h2>{active.title}</h2>
          <p>{active.hint}</p>
        </header>

        {tab === "signal" && (
          <div className="uc-signal-grid">
            <UsageChart period={period} updateKey={period} />
            <ProviderGraph
              providers={providers}
              activeRequests={stats?.activeRequests || []}
              lastProvider={stats?.recentRequests?.[0]?.provider || ""}
            />
          </div>
        )}
        {tab === "leaderboard" && <ModelLeaderboardTab period={period} />}
        {tab === "savings" && <TokenSavingsTab period={period} />}
        {tab === "insights" && <InsightsTab />}
        {tab === "errors" && <ErrorClassificationTab period={period} />}
        {tab === "details" && <RequestDetailsTab />}
        {tab === "logs" && <RequestLogger />}
      </section>
    </div>
  );
}
