"use client";

import { useEffect, useState } from "react";
import dynamic from "next/dynamic";
import ProviderGraph from "./ProviderGraph";
import { FREE_PROVIDERS, AI_PROVIDERS } from "@/shared/constants/providers";

const UsageChart = dynamic(() => import("./UsageChart"), { ssr: false });
const RequestLogger = dynamic(() => import("@/shared/components/RequestLogger"), { ssr: false });

const PERIODS = [
  { value: "today", label: "Today" },
  { value: "24h", label: "24h" },
  { value: "7d", label: "7D" },
  { value: "30d", label: "30D" },
  { value: "60d", label: "60D" },
  { value: "all", label: "All" },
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

// Savings sits below the provider map: one strip with the period's
// avoided tokens, avoided cost and cache hit share.
function SavingsStrip({ period }) {
  const [data, setData] = useState(null);
  useEffect(() => {
    let alive = true;
    fetch(`/api/usage/token-savings?period=${period}`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (alive) setData(d); })
      .catch(() => {});
    return () => { alive = false; };
  }, [period]);

  const totals = data?.totals || {};
  const savedTokens = Number(totals.savedTokens) || 0;
  const savedCost = Number(totals.savedCost) || 0;
  const hitRate = savedTokens > 0 && Number(totals.totalTokens) > 0
    ? `${Math.round((savedTokens / Number(totals.totalTokens)) * 100)}%`
    : "n/a";

  return (
    <section className="us-savings" aria-label="Savings">
      <div className="us-savings-head">
        <h3>Savings</h3>
      </div>
      <div className="us-savings-grid">
        <div className="us-savings-cell">
          <span>Saved tokens</span>
          <strong>{compact(savedTokens)}</strong>
        </div>
        <div className="us-savings-cell">
          <span>Est. saved</span>
          <strong>{usd(savedCost)}</strong>
        </div>
        <div className="us-savings-cell">
          <span>Cache share</span>
          <strong>{hitRate}</strong>
        </div>
      </div>
    </section>
  );
}

export default function UsageConsole({ period, setPeriod }) {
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
  const figures = [
    { label: "Requests", value: compact(stats?.totalRequests ?? 0), tone: "yellow" },
    { label: "Tokens", value: compact(totalTokens), tone: "mint" },
    { label: "Spend", value: usd(stats?.totalCost), tone: "sky" },
    { label: "Success", value: successRate, tone: "lilac" },
  ];

  return (
    <div className="ul-console">
      <div className="ul-mast">
        <div className="ul-mast-id">
          <strong>Overview</strong>
        </div>
        <div className="ul-period" role="group" aria-label="Reporting period">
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

      <div className="ul-figures">
        {figures.map((f) => (
          <div key={f.label} className={`ul-figure is-${f.tone}`}>
            <span className="ul-figure-label">{f.label}</span>
            <strong>{f.value}</strong>
          </div>
        ))}
      </div>

      <div className="ul-signal">
        <UsageChart period={period} updateKey={period} />
        <ProviderGraph
          providers={providers}
          activeRequests={stats?.activeRequests || []}
          lastProvider={stats?.recentRequests?.[0]?.provider || ""}
        />
        <SavingsStrip period={period} />
        <RequestLogger />
      </div>
    </div>
  );
}
