import { NextResponse } from "next/server";
import { getAdapter } from "@/lib/db/driver.js";
import { cacheReadTokens } from "@/lib/db/repos/usageRepo.js";

export const dynamic = "force-dynamic";

const DAY_MS = 86400000;
const utcDay = (ts) => new Date(ts).toISOString().slice(0, 10);

function linearForecast(points) {
  // Ordinary least squares over (index, value). points: number[] oldest first.
  const n = points.length;
  if (n < 2) return { slope: 0, next: points.map(() => points[0] || 0) };
  const meanX = (n - 1) / 2;
  const meanY = points.reduce((a, b) => a + b, 0) / n;
  let num = 0, den = 0;
  points.forEach((y, x) => { num += (x - meanX) * (y - meanY); den += (x - meanX) ** 2; });
  const slope = den ? num / den : 0;
  const intercept = meanY - slope * meanX;
  const next = Array.from({ length: 7 }, (_, i) => Math.max(0, intercept + slope * (n + i)));
  return { slope, next };
}

export async function GET(request) {
  const url = new URL(request.url);
  const days = Math.min(90, Math.max(1, Number(url.searchParams.get("days")) || 14));
  const db = await getAdapter();
  const startIso = new Date(Date.now() - days * DAY_MS).toISOString();
  const rows = db.all(
    `SELECT timestamp, provider, model, promptTokens, completionTokens, cost, tokens, status
       FROM usageHistory WHERE timestamp >= ?`,
    [startIso]
  );

  // ---- daily cost series (for forecast) ----
  const daily = new Map();
  for (let i = days - 1; i >= 0; i--) daily.set(utcDay(Date.now() - i * DAY_MS), 0);
  for (const r of rows) {
    const key = utcDay(new Date(r.timestamp).getTime());
    if (daily.has(key)) daily.set(key, daily.get(key) + (Number(r.cost) || 0));
  }
  const series = [...daily.entries()].map(([date, cost]) => ({ date, cost: Math.round(cost * 1e6) / 1e6 }));
  const values = series.map((s) => s.cost);
  const { slope, next } = linearForecast(values);
  const next7 = next.map((c) => Math.round(c * 1e6) / 1e6);
  const spent7 = values.slice(-7).reduce((a, b) => a + b, 0);
  const monthStart = new Date();
  monthStart.setUTCDate(1); monthStart.setUTCHours(0, 0, 0, 0);
  const monthSpent = rows
    .filter((r) => new Date(r.timestamp).getTime() >= monthStart.getTime())
    .reduce((a, r) => a + (Number(r.cost) || 0), 0);
  const daysLeftInMonth = Math.ceil((Date.UTC(monthStart.getUTCFullYear(), monthStart.getUTCMonth() + 1, 1) - Date.now()) / DAY_MS);
  const forecast = {
    series,
    dailyTrendUsd: Math.round(slope * 1e6) / 1e6,
    next7Days: next7,
    next7TotalUsd: Math.round(next7.reduce((a, b) => a + b, 0) * 1e6) / 1e6,
    spentLast7DaysUsd: Math.round(spent7 * 1e6) / 1e6,
    monthToDateUsd: Math.round(monthSpent * 1e6) / 1e6,
    projectedMonthUsd: Math.round((monthSpent + Math.max(0, slope) * daysLeftInMonth) * 1e6) / 1e6,
    daysLeftInMonth,
  };

  // ---- cache efficiency per provider/model ----
  const cacheMap = new Map();
  let allPrompt = 0, allCached = 0;
  for (const r of rows) {
    let tokens = null;
    try { tokens = r.tokens ? JSON.parse(r.tokens) : null; } catch { tokens = null; }
    const cached = cacheReadTokens(tokens);
    const prompt = Number(r.promptTokens) || 0;
    allPrompt += prompt; allCached += cached;
    const key = `${r.provider || "unknown"}/${r.model || "unknown"}`;
    const agg = cacheMap.get(key) || { provider: r.provider || "unknown", model: r.model || "unknown", requests: 0, promptTokens: 0, cachedTokens: 0, cost: 0 };
    agg.requests += 1; agg.promptTokens += prompt; agg.cachedTokens += cached; agg.cost += Number(r.cost) || 0;
    cacheMap.set(key, agg);
  }
  const cacheRows = [...cacheMap.values()]
    .map((a) => ({
      ...a,
      hitRate: a.promptTokens ? Math.round((a.cachedTokens / a.promptTokens) * 1000) / 10 : 0,
      // Blend of what this model actually bills per prompt token, applied to the
      // tokens it served from cache. An estimate, not an invoice.
      savedUsd: a.promptTokens
        ? Math.round(((a.cost / a.promptTokens) * a.cachedTokens) * 1e6) / 1e6
        : 0,
    }))
    .sort((a, b) => b.cachedTokens - a.cachedTokens);
  const cache = {
    overallHitRate: allPrompt ? Math.round((allCached / allPrompt) * 1000) / 10 : 0,
    totalPromptTokens: allPrompt,
    totalCachedTokens: allCached,
    estimatedSavedUsd: Math.round(cacheRows.reduce((a, r) => a + r.savedUsd, 0) * 1e6) / 1e6,
    rows: cacheRows,
  };

  // ---- error heatmap: provider x UTC hour ----
  const heat = new Map();
  const hourTotals = Array(24).fill(0);
  let errors = 0;
  for (const r of rows) {
    const hour = new Date(r.timestamp).getUTCHours();
    const ok = String(r.status || "").toLowerCase().startsWith("2") || String(r.status || "").toLowerCase() === "success" || String(r.status || "") === "200";
    hourTotals[hour] += 1;
    if (ok) continue;
    errors += 1;
    const key = r.provider || "unknown";
    const cells = heat.get(key) || Array(24).fill(0);
    cells[hour] += 1;
    heat.set(key, cells);
  }
  const heatmap = {
    hours: Array.from({ length: 24 }, (_, i) => `${String(i).padStart(2, "0")}:00`),
    totalRequests: rows.length,
    totalErrors: errors,
    hourTotals,
    providers: [...heat.entries()].map(([provider, cells]) => ({ provider, cells })),
  };

  return NextResponse.json({ windowDays: days, forecast, cache, heatmap });
}
