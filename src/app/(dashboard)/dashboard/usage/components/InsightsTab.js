"use client";

import { useCallback, useEffect, useState } from "react";
import Card from "@/shared/components/Card";
import Button from "@/shared/components/Button";

const usd = (n) => `$${(Number(n) || 0).toFixed(4)}`;
const pct = (n) => `${(Number(n) || 0).toFixed(1)}%`;

// Heatmap tint: one ramp for error concentration, so a column of red reads at a
// glance without a legend.
function heatTint(count, max) {
  if (!count || !max) return "bg-surface-2";
  const step = count / max;
  if (step > 0.75) return "bg-red-500/80 text-white";
  if (step > 0.5) return "bg-red-500/55 text-white";
  if (step > 0.25) return "bg-red-500/30";
  return "bg-red-500/15";
}

export default function InsightsTab() {
  const [days, setDays] = useState(14);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [phases, setPhases] = useState(null);
  const [error, setError] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [insights, waterfall] = await Promise.all([
        fetch(`/api/analytics/insights?days=${days}`).then((r) => r.json()),
        fetch("/api/metrics/waterfall").then((r) => r.json()),
      ]);
      setData(insights);
      setPhases(waterfall);
    } catch (err) {
      setError(err?.message || "Failed to load insights");
    } finally {
      setLoading(false);
    }
  }, [days]);

  useEffect(() => { load(); }, [load]);

  const resetPhases = async () => {
    await fetch("/api/metrics/waterfall", { method: "POST" });
    load();
  };

  if (loading && !data) return <Card><p className="text-text-muted">Loading insights…</p></Card>;
  if (error) return <Card><p className="text-red-500">{error}</p></Card>;
  if (!data) return null;

  const { forecast, cache, heatmap } = data;
  const maxCell = Math.max(1, ...heatmap.providers.flatMap((p) => p.cells));
  const phaseRows = Object.entries(phases?.phases || {});

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div>
            <h3 className="font-semibold">Spend forecast</h3>
            <p className="text-xs text-text-muted">Linear trend over the last {days} days, projected 7 days ahead.</p>
          </div>
          <div className="flex gap-2">
            {[7, 14, 30].map((d) => (
              <Button key={d} size="sm" variant={d === days ? "primary" : "ghost"} onClick={() => setDays(d)}>{d}d</Button>
            ))}
            <Button size="sm" variant="ghost" onClick={load}>Refresh</Button>
          </div>
        </div>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mt-4">
          {[
            ["Last 7 days", usd(forecast.spentLast7DaysUsd)],
            ["Next 7 days", usd(forecast.next7TotalUsd)],
            ["Month to date", usd(forecast.monthToDateUsd)],
            ["Projected month", usd(forecast.projectedMonthUsd)],
          ].map(([label, value]) => (
            <div key={label} className="rounded-lg border border-border p-3">
              <p className="text-xs text-text-muted">{label}</p>
              <p className="text-lg font-semibold">{value}</p>
            </div>
          ))}
        </div>
        <p className="text-xs text-text-muted mt-3">
          Daily trend {usd(forecast.dailyTrendUsd)}/day · {forecast.daysLeftInMonth} days left this month
          {forecast.dailyTrendUsd > 0 ? " · budget checkpoint: set a monthly cap in Endpoint & Keys" : ""}
        </p>
      </Card>

      <Card>
        <h3 className="font-semibold">Cache efficiency</h3>
        <p className="text-xs text-text-muted">
          Overall hit rate {pct(cache.overallHitRate)} · {cache.totalCachedTokens.toLocaleString()} of{" "}
          {cache.totalPromptTokens.toLocaleString()} prompt tokens served from cache · ~{usd(cache.estimatedSavedUsd)} saved
        </p>
        <div className="overflow-x-auto mt-3">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-text-muted text-xs">
                <th className="py-1 pr-3">Provider / Model</th>
                <th className="py-1 pr-3">Requests</th>
                <th className="py-1 pr-3">Prompt</th>
                <th className="py-1 pr-3">Cached</th>
                <th className="py-1 pr-3">Hit rate</th>
                <th className="py-1 pr-3">Saved</th>
              </tr>
            </thead>
            <tbody>
              {cache.rows.length === 0 && (
                <tr><td colSpan={6} className="py-3 text-text-muted">No usage in this window.</td></tr>
              )}
              {cache.rows.map((row) => (
                <tr key={`${row.provider}/${row.model}`} className="border-t border-border">
                  <td className="py-1 pr-3 font-mono text-xs">{row.provider}/{row.model}</td>
                  <td className="py-1 pr-3">{row.requests}</td>
                  <td className="py-1 pr-3">{row.promptTokens.toLocaleString()}</td>
                  <td className="py-1 pr-3">{row.cachedTokens.toLocaleString()}</td>
                  <td className="py-1 pr-3">{pct(row.hitRate)}</td>
                  <td className="py-1 pr-3">{usd(row.savedUsd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Card>
        <h3 className="font-semibold">Error heatmap (UTC hour)</h3>
        <p className="text-xs text-text-muted">
          {heatmap.totalErrors} of {heatmap.totalRequests} requests failed in this window.
        </p>
        <div className="overflow-x-auto mt-3">
          <div className="inline-block min-w-full">
            <div className="flex gap-1 mb-1 pl-40">
              {heatmap.hours.map((h) => (
                <div key={h} className="w-6 text-[9px] text-text-muted text-center">{h.slice(0, 2)}</div>
              ))}
            </div>
            {heatmap.providers.length === 0 && <p className="text-text-muted text-sm">No errors recorded.</p>}
            {heatmap.providers.map((p) => (
              <div key={p.provider} className="flex items-center gap-1 mb-1">
                <div className="w-40 text-xs font-mono truncate pr-2">{p.provider}</div>
                {p.cells.map((count, hour) => (
                  <div
                    key={hour}
                    title={`${p.provider} ${heatmap.hours[hour]} · ${count} errors`}
                    className={`w-6 h-5 rounded-sm text-[9px] flex items-center justify-center ${heatTint(count, maxCell)}`}
                  >
                    {count || ""}
                  </div>
                ))}
              </div>
            ))}
          </div>
        </div>
      </Card>

      <Card>
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div>
            <h3 className="font-semibold">Latency waterfall</h3>
            <p className="text-xs text-text-muted">
              Per-hop percentiles across {phases?.window ?? 0} retained samples. gate = key/quota check,
              route = model + credential pick, upstream_headers = time to provider response.
            </p>
          </div>
          <Button size="sm" variant="ghost" onClick={resetPhases}>Reset samples</Button>
        </div>
        <div className="overflow-x-auto mt-3">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-text-muted text-xs">
                <th className="py-1 pr-3">Hop</th>
                <th className="py-1 pr-3">Samples</th>
                <th className="py-1 pr-3">p50</th>
                <th className="py-1 pr-3">p90</th>
                <th className="py-1 pr-3">p99</th>
                <th className="py-1 pr-3">max</th>
              </tr>
            </thead>
            <tbody>
              {phaseRows.length === 0 && (
                <tr><td colSpan={6} className="py-3 text-text-muted">No samples yet — send a chat request.</td></tr>
              )}
              {phaseRows.map(([phase, s]) => (
                <tr key={phase} className="border-t border-border">
                  <td className="py-1 pr-3 font-mono text-xs">{phase}</td>
                  <td className="py-1 pr-3">{s.count}</td>
                  <td className="py-1 pr-3">{Math.round(s.p50)} ms</td>
                  <td className="py-1 pr-3">{Math.round(s.p90)} ms</td>
                  <td className="py-1 pr-3">{Math.round(s.p99)} ms</td>
                  <td className="py-1 pr-3">{Math.round(s.max)} ms</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}
