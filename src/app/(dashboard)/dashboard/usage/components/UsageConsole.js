"use client";

import { useEffect, useState } from "react";
import dynamic from "next/dynamic";
import ProviderGraph from "./ProviderGraph";
import { FREE_PROVIDERS, AI_PROVIDERS } from "@/shared/constants/providers";
import LazySection from "./LazySection";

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
  { id: "uc-signal", label: "Signal" },
  { id: "uc-leaderboard", label: "Leaderboard" },
  { id: "uc-savings", label: "Savings" },
  { id: "uc-insights", label: "Insights" },
  { id: "uc-errors", label: "Errors" },
  { id: "uc-details", label: "Details" },
  { id: "uc-logs", label: "Logs" },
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

// One continuous dark telemetry band. Every former Usage tab is a section in
// this single scroll, no tab switching anywhere.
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
  return (
    <div className="uc-console">
      <div className="uc-rail" aria-label="Usage sections">
        <div className="uc-rail-mark">9R</div>
        {SECTIONS.map((s) => (
          <a key={s.id} href={`#${s.id}`} className="uc-rail-link">{s.label}</a>
        ))}
      </div>

      <div className="uc-main">
        <header className="uc-head">
          <div className="uc-head-top">
            <div>
              <h1 data-reveal-title>Usage telemetry</h1>
              <p>One continuous report of traffic, spend, errors and request detail.</p>
            </div>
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
            <div><span>Requests</span><strong>{compact(stats?.totalRequests ?? 0)}</strong></div>
            <div><span>Tokens</span><strong>{compact(totalTokens)}</strong></div>
            <div><span>Spend</span><strong>{usd(stats?.totalCost)}</strong></div>
            <div><span>Success</span><strong>{successRate}</strong></div>
          </div>
        </header>

        <section id="uc-signal" className="uc-section uc-signal-section">
          <header className="uc-section-head">
            <h2>Request timeline and provider universe</h2>
            <p>Request volume by day alongside the connected providers orbiting 9Router, with node names and active routes visible on the hex lattice.</p>
          </header>
          <div className="uc-signal-grid">
            <UsageChart period={period} updateKey={period} />
            <ProviderGraph
              providers={providers}
              activeRequests={stats?.activeRequests || []}
              lastProvider={stats?.recentRequests?.[0]?.provider || ""}
            />
          </div>
        </section>

        <LazySection id="uc-leaderboard" title="Leaderboard" hint="Models ranked by traffic and spend in this period.">
          <ModelLeaderboardTab period={period} />
        </LazySection>

        <LazySection id="uc-savings" title="Savings" hint="Prompt cache hits and estimated token savings measured across the selected period.">
          <TokenSavingsTab period={period} />
        </LazySection>

        <LazySection id="uc-insights" title="Insights" hint="Spend forecast, cache hit rate and error density across the selected time window.">
          <InsightsTab />
        </LazySection>

        <LazySection id="uc-errors" title="Errors" hint="Failure classes recorded in this period.">
          <ErrorClassificationTab period={period} />
        </LazySection>

        <LazySection id="uc-details" title="Request details" hint="Individual calls with payload inspection and replay.">
          <RequestDetailsTab />
        </LazySection>

        <LazySection id="uc-logs" title="Logs" hint="Recent request stream across the instance.">
          <RequestLogger />
        </LazySection>
      </div>
    </div>
  );
}
