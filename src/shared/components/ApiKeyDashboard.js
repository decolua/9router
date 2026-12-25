"use client";

import { useEffect, useMemo, useState } from "react";

const PERIODS = [
  { value: "today", label: "Today" },
  { value: "24h", label: "24h" },
  { value: "7d", label: "7D" },
  { value: "30d", label: "30D" },
  { value: "60d", label: "60D" },
  { value: "all", label: "All" },
];

const PERMISSION_LABELS = {
  viewUsage: "Usage",
  manageApiKeys: "Keys",
  manageModels: "Models",
  manageProviders: "Providers",
  manageTools: "CLI tools",
  manageAdvanced: "Advanced",
  managePlugins: "Plugins",
  manageMediaProviders: "Media",
};

const STATUS_RANK = { ready: 0, limited: 1, cooldown: 2, unavailable: 3 };
const STATUS_LABEL = { ready: "Ready", limited: "Limited", cooldown: "Cooling down", unavailable: "Unavailable" };

function fmtTokens(value) {
  const n = Number(value) || 0;
  if (n >= 1e9) return `${(n / 1e9).toFixed(1).replace(/\.0$/, "")}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1).replace(/\.0$/, "")}K`;
  return n.toLocaleString();
}

function fmtNumber(value) {
  return (Number(value) || 0).toLocaleString();
}

function fmtUsd(value) {
  const n = Number(value) || 0;
  if (n === 0) return "$0.00";
  if (Math.abs(n) < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

function fmtDate(value) {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

function fmtTime(value) {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function pctOf(part, total) {
  const t = Number(total) || 0;
  return t > 0 ? Math.max(0, Math.min(100, ((Number(part) || 0) / t) * 100)) : 0;
}

function contextLabel(win) {
  const n = Number(win);
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n >= 1e6) return `${Math.round(n / 1e6)}M context`;
  if (n >= 1000) return `${Math.round(n / 1000)}K context`;
  return `${n} context`;
}

function resetLabel(keyRow) {
  if (!keyRow) return "";
  const span = keyRow.resetInterval;
  if (!span || span === "never") return "No quota window";
  const nice = { "5h": "5 hours", "10h": "10 hours", "24h": "24 hours", "1d": "24 hours", "7d": "7 days", "14d": "14 days", "30d": "30 days" }[span] || span;
  return `Resets every ${nice}`;
}

function Kpi({ label, value, limit, caption, percent }) {
  const hasBar = typeof percent === "number" && Number.isFinite(percent);
  const pct = hasBar ? Math.max(0, Math.min(100, percent)) : 0;
  const tone = !hasBar ? "is-open" : pct >= 90 ? "is-hot" : pct >= 70 ? "is-warm" : "is-calm";
  return (
    <article className={`ak-kpi ${tone}`}>
      <div className="ak-kpi-head">
        <span className="ak-kpi-label">{label}</span>
        {hasBar ? <span className="ak-kpi-pct">{pct.toFixed(0)}% used</span> : null}
      </div>
      <p className="ak-kpi-val">{value}</p>
      <div className="ak-bullet" role={hasBar ? "progressbar" : undefined} aria-valuenow={hasBar ? Math.round(pct) : undefined} aria-valuemin={hasBar ? 0 : undefined} aria-valuemax={hasBar ? 100 : undefined}>
        <span className="ak-bullet-fill" style={{ width: hasBar ? `${Math.max(pct, 1.5)}%` : "0%" }} />
        <span className="ak-bullet-target" aria-hidden="true" />
      </div>
      <p className="ak-kpi-sub">{limit ? <strong>{limit}</strong> : null} {caption}</p>
    </article>
  );
}

export default function ApiKeyDashboard() {
  const [status, setStatus] = useState(null);
  const [keyRow, setKeyRow] = useState(null);
  const [models, setModels] = useState(null);
  const [meta, setMeta] = useState(null);
  const [period, setPeriod] = useState("today");
  const [query, setQuery] = useState("");
  const [provider, setProvider] = useState("all");
  const [copied, setCopied] = useState("");
  const [keyLoaded, setKeyLoaded] = useState(false);

  const [usage, setUsage] = useState(null);
  const [chart, setChart] = useState([]);
  const [leaderboard, setLeaderboard] = useState([]);
  const [history, setHistory] = useState([]);
  const [sort, setSort] = useState("requests");
  const [metric, setMetric] = useState("requests");
  const [ledgerQuery, setLedgerQuery] = useState("");
  const [catalogOpen, setCatalogOpen] = useState(false);

  useEffect(() => {
    let alive = true;
    fetch("/api/auth/status", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (alive) setStatus(d); })
      .catch(() => {});

    const loadKey = () => {
      fetch("/api/usage/api-keys", { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (!alive) return;
          setKeyRow(d?.keys?.[0] || null);
          setKeyLoaded(true);
        })
        .catch(() => { if (alive) setKeyLoaded(true); });
    };
    loadKey();
    const timer = setInterval(loadKey, 30000);

    fetch("/api/usage/available-models", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!alive) return;
        setModels(Array.isArray(d?.models) ? d.models : []);
        setMeta({ total: d?.total || 0, keyName: d?.keyName || "" });
      })
      .catch(() => { if (alive) setModels([]); });

    return () => { alive = false; clearInterval(timer); };
  }, []);

  // Every panel below uses key-filtered endpoints. /api/usage/sparks intentionally
  // is not used here: it reports global totals even for a key session.
  useEffect(() => {
    let alive = true;
    const get = (url) => fetch(url, { cache: "no-store" }).then((r) => (r.ok ? r.json() : null));
    Promise.allSettled([
      get(`/api/usage/stats?period=${period}`),
      get(`/api/usage/chart?period=${period}`),
      get(`/api/usage/leaderboard?period=${period}`),
      get(`/api/usage/history?period=${period}`),
    ]).then(([stats, chartRes, board, hist]) => {
      if (!alive) return;
      if (stats.status === "fulfilled" && stats.value) setUsage(stats.value);
      if (chartRes.status === "fulfilled" && Array.isArray(chartRes.value)) setChart(chartRes.value);
      if (board.status === "fulfilled" && Array.isArray(board.value?.leaderboard)) setLeaderboard(board.value.leaderboard);
      if (hist.status === "fulfilled" && Array.isArray(hist.value?.history)) setHistory(hist.value.history);
    });
    return () => { alive = false; };
  }, [period]);

  const rows = useMemo(() => {
    if (!models) return null;
    const map = new Map();
    for (const m of models) {
      const id = String(m.model || m.name || "").trim();
      if (!id) continue;
      let row = map.get(id);
      if (!row) {
        row = { id, providers: new Set(), status: "ready", contextWindow: 0 };
        map.set(id, row);
      }
      if (m.provider) row.providers.add(String(m.provider));
      if ((STATUS_RANK[m.status] ?? 0) > (STATUS_RANK[row.status] ?? 0)) row.status = m.status;
      const win = Number(m.contextWindow) || 0;
      if (win > row.contextWindow) row.contextWindow = win;
    }
    return [...map.values()]
      .map((r) => ({ ...r, providers: [...r.providers] }))
      .sort((a, b) => {
        const s = (STATUS_RANK[a.status] ?? 0) - (STATUS_RANK[b.status] ?? 0);
        if (s !== 0) return s;
        return a.id.localeCompare(b.id);
      });
  }, [models]);

  const providerOptions = useMemo(() => {
    if (!rows) return [];
    const set = new Set();
    for (const r of rows) for (const p of r.providers) set.add(p);
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [rows]);

  const filtered = useMemo(() => {
    if (!rows) return null;
    const q = query.trim().toLowerCase();
    return rows.filter((r) => {
      if (provider !== "all" && !r.providers.includes(provider)) return false;
      if (!q) return true;
      if (r.id.toLowerCase().includes(q)) return true;
      return r.providers.some((p) => p.toLowerCase().includes(q));
    });
  }, [rows, query, provider]);

  // Merge leaderboard metrics with byModel metadata (cost, lastUsed).
  const modelRows = useMemo(() => {
    const byModel = usage?.byModel || {};
    const metaByModel = new Map();
    for (const [raw, info] of Object.entries(byModel)) {
      const bare = String(raw).replace(/\s*\([^)]*\)\s*$/, "").trim();
      metaByModel.set(raw, info);
      metaByModel.set(bare, info);
      if (info?.resolvedModel) {
        metaByModel.set(info.resolvedModel, info);
        metaByModel.set(`${info.provider}/${info.resolvedModel}`, info);
      }
    }
    const list = leaderboard.map((row, i) => {
      const extra = metaByModel.get(row.model) || {};
      const prompt = Number(row.promptTokens) || 0;
      const completion = Number(row.completionTokens) || 0;
      const total = Number(row.totalTokens) || prompt + completion;
      const requests = Number(row.requests) || 0;
      return {
        id: `${row.model}|${row.provider}|${i}`,
        model: row.model,
        provider: row.provider || extra.provider || "",
        requests,
        prompt,
        completion,
        total,
        avg: Number(row.avgTokensPerRequest) || (requests ? Math.round(total / requests) : 0),
        successRate: row.successRate,
        cost: Number(row.totalCost) || Number(extra.cost) || 0,
        lastUsed: extra.lastUsed || "",
      };
    });
    const key = sort === "tokens" ? "total" : sort === "cost" ? "cost" : "requests";
    return list.sort((a, b) => (b[key] - a[key]) || a.model.localeCompare(b.model));
  }, [leaderboard, usage, sort]);

  const ledgerRows = useMemo(() => {
    const q = ledgerQuery.trim().toLowerCase();
    if (!q) return modelRows;
    return modelRows.filter((r) => r.model.toLowerCase().includes(q) || String(r.provider).toLowerCase().includes(q));
  }, [modelRows, ledgerQuery]);

  const chartMax = useMemo(() => Math.max(0, ...chart.map((d) => Number(d?.[metric]) || 0)), [chart, metric]);
  const chartTotal = useMemo(() => chart.reduce((sum, d) => sum + (Number(d?.[metric]) || 0), 0), [chart, metric]);
  const peakIndex = useMemo(() => {
    if (!chartMax) return -1;
    return chart.findIndex((d) => (Number(d?.[metric]) || 0) === chartMax);
  }, [chart, chartMax, metric]);

  const providerRows = useMemo(() => Object.entries(usage?.byProvider || {})
    .map(([name, info]) => ({
      name,
      requests: Number(info?.requests) || 0,
      tokens: (Number(info?.promptTokens) || 0) + (Number(info?.completionTokens) || 0),
      cost: Number(info?.cost) || 0,
    }))
    .sort((a, b) => b.requests - a.requests), [usage]);

  const copy = (text, tag) => {
    if (!text) return;
    const done = () => {
      setCopied(tag);
      setTimeout(() => setCopied((c) => (c === tag ? "" : c)), 1600);
    };
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(() => {});
    }
  };

  const key = keyRow || {};
  const usedTokens = Number(key.usedTokens) || 0;
  const tokenLimit = Number(key.tokenLimit) || 0;
  const usedRequests = Number(key.usedRequests) || 0;
  const requestLimit = Number(key.requestLimit) || 0;
  const dailyLimit = Number(key.dailyCostLimit) || 0;
  const spentToday = Number(key.costSpentToday) || 0;
  const rpm = Number(key.rpmLimit) || 0;
  const tpm = Number(key.tpmLimit) || 0;
  const baseUrl = typeof window !== "undefined" ? `${window.location.origin}/v1` : "/v1";

  const enabledPerms = Object.entries(status?.permissions || {}).filter(([, on]) => on).map(([k]) => k);
  const allowedRaw = status?.allowedModels;
  const isAllAllowed = !allowedRaw || allowedRaw === "*";
  const allowedList = isAllAllowed
    ? []
    : Array.isArray(allowedRaw)
      ? allowedRaw
      : String(allowedRaw).split(",").map((s) => s.trim()).filter(Boolean);

  const list = filtered ? filtered.slice(0, 60) : [];
  const promptTokens = Number(usage?.totalPromptTokens) || 0;
  const completionTokens = Number(usage?.totalCompletionTokens) || 0;
  const cachedTokens = Number(usage?.totalCachedTokens) || 0;
  const mixTotal = promptTokens + completionTokens + cachedTokens;
  const periodRequests = Number(usage?.totalRequests) || 0;
  const periodCost = Number(usage?.totalCost) || 0;

  return (
    <div className="ak-dash">
      {/* Identity */}
      <section className="ak-hero">
        <div className="ak-hero-main">
          <p className="ak-eyebrow">API key session</p>
          <h1 className="ak-name">{key.name || status?.keyName || "API key"}</h1>
          <div className="ak-keyline">
            <code className="ak-keymask">{key.keyMasked || "sk-••••••"}</code>
            <button type="button" className={`ak-copy ${copied === "base" ? "is-done" : ""}`} onClick={() => copy(baseUrl, "base")}>
              <span className="material-symbols-outlined" aria-hidden="true">{copied === "base" ? "check" : "content_copy"}</span>
              {copied === "base" ? "Copied base URL" : "Copy base URL"}
            </button>
          </div>
          <div className="ak-chips">
            <span className={`ak-chip ${key.isActive === false ? "is-bad" : "is-good"}`}>
              <span className="ak-dot" aria-hidden="true" />
              {key.isActive === false ? "Disabled" : "Active"}
            </span>
            {key.createdAt ? <span className="ak-chip">Created {fmtDate(key.createdAt)}</span> : null}
            {key.expiresAt ? (
              <span className={`ak-chip ${key.expired ? "is-bad" : "is-warn"}`}>
                {key.expired ? "Expired" : "Expires"} {fmtDate(key.expiresAt)}
              </span>
            ) : (
              <span className="ak-chip">No expiry</span>
            )}
            <span className="ak-chip">{resetLabel(key) || "Loading window"}</span>
            <span className={`ak-chip ${isAllAllowed ? "" : "is-warn"}`}>
              {isAllAllowed ? "All models allowed" : `Limited to ${allowedList.length} model${allowedList.length === 1 ? "" : "s"}`}
            </span>
          </div>
        </div>
        <div className="ak-hero-side">
          <p className="ak-side-label">This key can open</p>
          <div className="ak-chips">
            {enabledPerms.length ? (
              enabledPerms.map((p) => (
                <span key={p} className="ak-chip is-plain">{PERMISSION_LABELS[p] || p}</span>
              ))
            ) : (
              <span className="ak-chip is-bad">No dashboard access</span>
            )}
          </div>
          <p className="ak-side-note">
            Signed in with a key, so this view only reports this key&apos;s own traffic and models.
          </p>
        </div>
      </section>

      {/* Reporting period */}
      <div className="ak-period" role="tablist" aria-label="Reporting period">
        <span className="ak-period-label">Period</span>
        {PERIODS.map((p) => (
          <button
            key={p.value}
            type="button"
            role="tab"
            aria-selected={period === p.value}
            className={period === p.value ? "is-on" : ""}
            onClick={() => setPeriod(p.value)}
          >
            {p.label}
          </button>
        ))}
      </div>

      {/* Bullet KPI strip */}
      <section className="ak-kpis" aria-label="Key limits and usage">
        <Kpi
          label="Tokens"
          value={fmtTokens(usedTokens)}
          limit={tokenLimit > 0 ? `/ ${fmtTokens(tokenLimit)}` : ""}
          caption={tokenLimit > 0 ? `${fmtTokens(Math.max(0, tokenLimit - usedTokens))} left in this window` : "No token limit on this key"}
          percent={tokenLimit > 0 ? (usedTokens / tokenLimit) * 100 : null}
        />
        <Kpi
          label="Requests"
          value={fmtTokens(usedRequests)}
          limit={requestLimit > 0 ? `/ ${fmtTokens(requestLimit)}` : ""}
          caption={requestLimit > 0 ? `${fmtTokens(Math.max(0, requestLimit - usedRequests))} requests left` : "No request cap, lifetime count"}
          percent={requestLimit > 0 ? (usedRequests / requestLimit) * 100 : null}
        />
        <Kpi
          label="Spend today"
          value={fmtUsd(dailyLimit > 0 ? spentToday : spentToday || Number(key.cost) || 0)}
          limit={dailyLimit > 0 ? `/ ${fmtUsd(dailyLimit)}` : ""}
          caption={dailyLimit > 0 ? `${fmtUsd(Math.max(0, dailyLimit - spentToday))} of today's budget left` : `Lifetime spend ${fmtUsd(Number(key.cost) || 0)}`}
          percent={dailyLimit > 0 ? (spentToday / dailyLimit) * 100 : null}
        />
        <Kpi
          label="Rate limits"
          value={rpm > 0 || tpm > 0 ? `${rpm > 0 ? `${rpm} rpm` : "no rpm cap"} / ${tpm > 0 ? `${fmtTokens(tpm)} tpm` : "no tpm cap"}` : "Unlimited"}
          caption={
            Number(key.errorRate) > 0
              ? `${(Number(key.errorRate) * 100).toFixed(1)}% of requests errored`
              : key.lastUsed
                ? `Last used ${fmtDate(key.lastUsed)}`
                : "No requests yet"
          }
          percent={null}
        />
      </section>

      {/* Activity chart + token mix */}
      <section className="ak-grid-2">
        <div className="ak-panel">
          <div className="ak-panel-head">
            <div>
              <p className="ak-eyebrow">Activity</p>
              <h2 className="ak-h2">{metric === "requests" ? "Requests per day" : "Tokens per day"}</h2>
            </div>
            <div className="ak-seg" role="tablist" aria-label="Chart metric">
              {["requests", "tokens"].map((m) => (
                <button key={m} type="button" role="tab" aria-selected={metric === m} className={metric === m ? "is-on" : ""} onClick={() => setMetric(m)}>
                  {m === "requests" ? "Requests" : "Tokens"}
                </button>
              ))}
            </div>
          </div>
          <div className="ak-chart-meta">
            <span className="ak-figure">{fmtNumber(chartTotal)} <small>{metric === "requests" ? "requests" : "tokens"}</small></span>
            <span className="ak-chart-note">{periodRequests} requests, {fmtUsd(periodCost)} in this period</span>
          </div>
          {chart.length === 0 || chartMax === 0 ? (
            <p className="ak-empty">No calls recorded in this period.</p>
          ) : (
            <>
              <div className="ak-chart-bars" role="img" aria-label={`Daily ${metric}, peak ${fmtNumber(chartMax)}`}>
                {chart.map((d, i) => {
                  const val = Number(d?.[metric]) || 0;
                  const h = val > 0 ? Math.max(4, (val / chartMax) * 100) : 0;
                  return (
                    <div
                      key={`${d?.label}-${i}`}
                      className={`ak-bar ${i === peakIndex ? "is-peak" : ""} ${val === 0 ? "is-zero" : ""}`}
                      title={`${d?.label || `Day ${i + 1}`}: ${fmtNumber(val)} ${metric}`}
                    >
                      <span className="ak-bar-fill" style={{ height: `${h}%` }} />
                    </div>
                  );
                })}
              </div>
              <div className="ak-axis">
                <span>{chart[0]?.label}</span>
                <span>{chart[Math.floor(chart.length / 2)]?.label}</span>
                <span>{chart[chart.length - 1]?.label}</span>
              </div>
            </>
          )}
        </div>

        <div className="ak-panel">
          <div className="ak-panel-head">
            <div>
              <p className="ak-eyebrow">Composition</p>
              <h2 className="ak-h2">Token mix and providers</h2>
            </div>
            <span className="ak-count">{fmtTokens(mixTotal)} total</span>
          </div>
          {mixTotal === 0 ? (
            <p className="ak-empty">No token usage in this period.</p>
          ) : (
            <>
              <div className="ak-mix-track" role="img" aria-label="Prompt, completion and cached token share">
                <span className="ak-mix-seg is-prompt" style={{ width: `${pctOf(promptTokens, mixTotal)}%` }} />
                <span className="ak-mix-seg is-completion" style={{ width: `${pctOf(completionTokens, mixTotal)}%` }} />
                <span className="ak-mix-seg is-cached" style={{ width: `${pctOf(cachedTokens, mixTotal)}%` }} />
              </div>
              <ul className="ak-mix-legend">
                <li><span className="ak-swatch is-prompt" />Prompt <strong>{fmtNumber(promptTokens)}</strong></li>
                <li><span className="ak-swatch is-completion" />Completion <strong>{fmtNumber(completionTokens)}</strong></li>
                <li><span className="ak-swatch is-cached" />Cached <strong>{fmtNumber(cachedTokens)}</strong></li>
              </ul>
              <p className="ak-side-label">By provider</p>
              <ul className="ak-prov-rows">
                {providerRows.slice(0, 5).map((p) => (
                  <li key={p.name}>
                    <span className="ak-prov-name" title={p.name}>{p.name}</span>
                    <span className="ak-prov-bar"><span style={{ width: `${pctOf(p.requests, periodRequests)}%` }} /></span>
                    <span className="ak-num">{fmtNumber(p.requests)}</span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      </section>

      {/* Model traffic ledger */}
      <section className="ak-panel">
        <div className="ak-panel-head">
          <div>
            <p className="ak-eyebrow">Models used</p>
            <h2 className="ak-h2">Traffic ledger</h2>
          </div>
          <div className="ak-tools-inline">
            <label className="ak-search">
              <span className="material-symbols-outlined" aria-hidden="true">search</span>
              <input type="search" placeholder="Filter model" value={ledgerQuery} onChange={(e) => setLedgerQuery(e.target.value)} aria-label="Filter used models" />
            </label>
            <div className="ak-seg" role="tablist" aria-label="Sort ledger">
              {[["requests", "Calls"], ["tokens", "Tokens"], ["cost", "Cost"]].map(([v, l]) => (
                <button key={v} type="button" role="tab" aria-selected={sort === v} className={sort === v ? "is-on" : ""} onClick={() => setSort(v)}>
                  {l}
                </button>
              ))}
            </div>
          </div>
        </div>
        {modelRows.length === 0 ? (
          <p className="ak-empty">No model calls recorded for this key in the selected period.</p>
        ) : (
          <div className="ak-table-wrap">
            <table className="ak-table">
              <thead>
                <tr>
                  <th scope="col">#</th>
                  <th scope="col">Model</th>
                  <th scope="col" className="ak-num">Calls</th>
                  <th scope="col" className="ak-num">Prompt</th>
                  <th scope="col" className="ak-num">Output</th>
                  <th scope="col" className="ak-num">Avg / call</th>
                  <th scope="col" className="ak-num">Success</th>
                  <th scope="col" className="ak-num">Cost</th>
                  <th scope="col">Share</th>
                  <th scope="col">Last used</th>
                </tr>
              </thead>
              <tbody>
                {ledgerRows.map((r, i) => {
                  const share = pctOf(r.requests, periodRequests) || pctOf(r.requests, modelRows[0]?.requests);
                  return (
                    <tr key={r.id} className={i < 3 ? "is-top" : ""}>
                      <td className="ak-rank">{String(i + 1).padStart(2, "0")}</td>
                      <td className="ak-model-cell">
                        <button type="button" className="ak-model-btn" title={`Copy ${r.model}`} onClick={() => copy(r.model, r.model)}>
                          {copied === r.model ? "Copied" : r.model}
                        </button>
                        {r.provider ? <span className="ak-model-prov">{r.provider}</span> : null}
                      </td>
                      <td className="ak-num">{fmtNumber(r.requests)}</td>
                      <td className="ak-num">{fmtNumber(r.prompt)}</td>
                      <td className="ak-num">{fmtNumber(r.completion)}</td>
                      <td className="ak-num">{fmtNumber(r.avg)}</td>
                      <td className="ak-num">{r.successRate != null ? `${Number(r.successRate).toFixed(0)}%` : "n/a"}</td>
                      <td className="ak-num">{fmtUsd(r.cost)}</td>
                      <td className="ak-share-cell">
                        <span className="ak-share"><span style={{ width: `${share}%` }} /></span>
                        <span className="ak-share-num">{share.toFixed(0)}%</span>
                      </td>
                      <td className="ak-last">{r.lastUsed ? fmtDate(r.lastUsed) : "n/a"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {ledgerRows.length > 0 && ledgerRows.length !== modelRows.length ? (
          <p className="ak-footnote">Showing {ledgerRows.length} of {modelRows.length} used models.</p>
        ) : null}
      </section>

      {/* Recent calls */}
      <section className="ak-panel">
        <div className="ak-panel-head">
          <div>
            <p className="ak-eyebrow">Recent calls</p>
            <h2 className="ak-h2">Last requests from this key</h2>
          </div>
          <span className="ak-count">{history.length} recorded</span>
        </div>
        {history.length === 0 ? (
          <p className="ak-empty">No requests recorded in this period.</p>
        ) : (
          <ul className="ak-recent">
            {history.slice(0, 8).map((h, i) => {
              const code = String(h.status || "");
              const ok = !code || code === "200" || code === "ok" || (Number(code) >= 200 && Number(code) < 300);
              const total = Number(h.tokens?.total_tokens) || 0;
              return (
                <li key={`${h.timestamp}-${i}`}>
                  <span className={`ak-call-status ${ok ? "is-ok" : "is-bad"}`}>{ok ? "OK" : code || "ERR"}</span>
                  <span className="ak-call-model" title={h.model}>{h.model || "unknown"}</span>
                  <span className="ak-call-prov">{h.provider || ""}</span>
                  <span className="ak-num">{fmtNumber(total)} tok</span>
                  <span className="ak-call-time">{fmtTime(h.timestamp)}</span>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {/* Callable catalog */}
      <section className="ak-panel">
        <button
          type="button"
          className="ak-collapse-head"
          aria-expanded={catalogOpen}
          onClick={() => setCatalogOpen((v) => !v)}
        >
          <span>
            <span className="ak-eyebrow">Catalog</span>
            <span className="ak-h2">Models this key can call</span>
          </span>
          <span className="ak-count">
            {rows ? `${rows.length.toLocaleString()} model${rows.length === 1 ? "" : "s"}` : "Loading"}
            {meta?.total ? ` of ${meta.total.toLocaleString()} routed` : ""}
            <span className="material-symbols-outlined" aria-hidden="true">{catalogOpen ? "expand_less" : "expand_more"}</span>
          </span>
        </button>

        {catalogOpen && (
          <>
            {!isAllAllowed ? (
              <p className="ak-note">
                This key is restricted to <strong>{allowedList.length}</strong> model{allowedList.length === 1 ? "" : "s"}:{" "}
                {allowedList.slice(0, 12).join(", ")}{allowedList.length > 12 ? `, +${allowedList.length - 12} more` : ""}
              </p>
            ) : null}

            <div className="ak-tools">
              <label className="ak-search">
                <span className="material-symbols-outlined" aria-hidden="true">search</span>
                <input
                  type="search"
                  placeholder="Search model or provider"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  aria-label="Search models"
                />
              </label>
              <select className="ak-select" value={provider} onChange={(e) => setProvider(e.target.value)} aria-label="Filter by provider">
                <option value="all">All providers</option>
                {providerOptions.map((p) => (
                  <option key={p} value={p}>{p}</option>
                ))}
              </select>
            </div>

            {filtered === null ? (
              <p className="ak-empty">Loading the catalog this key may call…</p>
            ) : filtered.length === 0 ? (
              <p className="ak-empty">No model matches that search.</p>
            ) : (
              <>
                <ul className="ak-mlist">
                  {list.map((r) => {
                    const ctx = contextLabel(r.contextWindow);
                    const label = r.providers.length > 2
                      ? `${r.providers.slice(0, 2).join(", ")} +${r.providers.length - 2}`
                      : r.providers.join(", ");
                    return (
                      <li key={r.id} className="ak-mrow">
                        <div className="ak-mmain">
                          <button type="button" className="ak-mname" title={`Copy ${r.id}`} onClick={() => copy(r.id, r.id)}>
                            {copied === r.id ? "Copied" : r.id}
                          </button>
                          <span className="ak-msub">
                            {ctx ? `${ctx}, ` : ""}{label}
                          </span>
                        </div>
                        <span className={`ak-status is-${r.status || "ready"}`}>
                          <span className="ak-dot" aria-hidden="true" />
                          {STATUS_LABEL[r.status] || "Ready"}
                        </span>
                      </li>
                    );
                  })}
                </ul>
                <p className="ak-footnote">
                  Showing {list.length.toLocaleString()} of {filtered.length.toLocaleString()}
                  {filtered.length !== rows.length ? ` (${rows.length.toLocaleString()} total)` : ""}. Type in the search box to narrow the list, click a model to copy its id.
                </p>
              </>
            )}
          </>
        )}
      </section>

      {!keyLoaded ? <p className="ak-empty">Loading key limits…</p> : null}
    </div>
  );
}
