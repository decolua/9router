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

const SECTIONS = [
  { title: "Timeline and provider universe", hint: "Request volume by day alongside the connected providers orbiting 9Router." },
  { title: "Leaderboard", hint: "Models ranked by traffic and spend in this period." },
  { title: "Savings", hint: "Prompt cache hits and estimated token savings measured across the selected period." },
  { title: "Insights", hint: "Spend forecast, cache hit rate and error density across the selected time window." },
  { title: "Errors", hint: "Failure classes recorded in this period." },
  { title: "Request details", hint: "Individual calls with payload inspection and replay." },
  { title: "Logs", hint: "Recent request stream across the instance." },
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

function Section({ title, hint, children }) {
  return (
    <section className="uc-block">
      <header className="uc-body-head">
        <h2>{title}</h2>
        <p>{hint}</p>
      </header>
      {children}
    </section>
  );
}

// All usage views live on one page: period controls and a single KPI strip on
// top, then every section stacked under a plain rule with no tab switching.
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
  const readouts = [
    { label: "Requests", value: compact(stats?.totalRequests ?? 0), tone: "yellow" },
    { label: "Tokens", value: compact(totalTokens), tone: "mint" },
    { label: "Spend", value: usd(stats?.totalCost), tone: "sky" },
    { label: "Success", value: successRate, tone: "lilac" },
  ];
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

      <div className="uc-strip">
        {readouts.map((r) => (
          <div key={r.label} className={`uc-stat is-${r.tone}`}>
            <span className="uc-stat-label">{r.label}</span>
            <strong>{r.value}</strong>
          </div>
        ))}
      </div>

      <Section title={SECTIONS[0].title} hint={SECTIONS[0].hint}>
        <div className="uc-signal-grid">
          <UsageChart period={period} updateKey={period} />
          <ProviderGraph
            providers={providers}
            activeRequests={stats?.activeRequests || []}
            lastProvider={stats?.recentRequests?.[0]?.provider || ""}
          />
        </div>
      </Section>
      <Section title={SECTIONS[1].title} hint={SECTIONS[1].hint}>
        <ModelLeaderboardTab period={period} />
      </Section>
      <Section title={SECTIONS[2].title} hint={SECTIONS[2].hint}>
        <TokenSavingsTab period={period} />
      </Section>
      <Section title={SECTIONS[3].title} hint={SECTIONS[3].hint}>
        <InsightsTab />
      </Section>
      <Section title={SECTIONS[4].title} hint={SECTIONS[4].hint}>
        <ErrorClassificationTab period={period} />
      </Section>
      <Section title={SECTIONS[5].title} hint={SECTIONS[5].hint}>
        <RequestDetailsTab />
      </Section>
      <Section title={SECTIONS[6].title} hint={SECTIONS[6].hint}>
        <RequestLogger />
      </Section>
    </div>
  );
}
