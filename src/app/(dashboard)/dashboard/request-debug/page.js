"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Card from "@/shared/components/Card";
import Button from "@/shared/components/Button";

function fmtTime(iso) {
  try {
    return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    return iso;
  }
}

function buildMarkdown(entry, systemPrompt) {
  const md = [];
  md.push(`# 9router request ${entry.id}`);
  md.push("");
  md.push(`- Time: ${entry.at}`);
  md.push(`- Provider: ${entry.provider || "n/a"}`);
  md.push(`- Model: ${entry.model || "n/a"}`);
  md.push(`- Path: ${entry.method} ${entry.path || "n/a"}`);
  md.push(`- Status: ${entry.status ?? "n/a"} (${entry.durationMs} ms${entry.stream ? ", streamed" : ""})`);
  md.push("");
  md.push("## System prompt");
  md.push("```text");
  md.push(systemPrompt || "(none)");
  md.push("```");
  md.push("");
  md.push("## Request body");
  md.push("```json");
  md.push(JSON.stringify(entry.body, null, 2));
  md.push("```");
  md.push("");
  md.push("## Headers");
  md.push("```json");
  md.push(JSON.stringify(entry.headers, null, 2));
  md.push("```");
  if (entry.responseText) {
    md.push("");
    md.push("## Response");
    md.push("```text");
    md.push(entry.responseText);
    md.push("```");
  }
  return md.join("\n");
}

const TABS = [
  { id: "overview", label: "Overview", icon: "subject" },
  { id: "request", label: "Request", icon: "data_object" },
  { id: "response", label: "Response", icon: "reply" },
  { id: "headers", label: "Headers", icon: "sell" },
];

export default function RequestDebugPage() {
  const [entries, setEntries] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [detail, setDetail] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState("overview");
  const [openDetail, setOpenDetail] = useState(false);
  const [statusFilter, setStatusFilter] = useState("all");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/request-debug", { cache: "no-store" });
      const data = await res.json();
      setEntries(data.entries || []);
      setSelectedId((cur) => cur || data.entries?.[0]?.id || null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    if (!selectedId) { setDetail(null); return undefined; }
    let alive = true;
    setDetail(null);
    fetch(`/api/request-debug/${selectedId}`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (alive) setDetail(d); })
      .catch(() => {});
    return () => { alive = false; };
  }, [selectedId]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter((e) =>
      [e.model, e.provider, e.path, String(e.status)].filter(Boolean).join(" ").toLowerCase().includes(q)
    );
  }, [entries, query]);

  const stats = useMemo(() => {
    const total = entries.length;
    const errors = entries.filter((e) => (e.status || 0) >= 400).length;
    const avg = total ? Math.round(entries.reduce((n, e) => n + (e.durationMs || 0), 0) / total) : 0;
    return { total, errors, avg };
  }, [entries]);

  const entry = detail?.entry;
  const markdown = useMemo(() => (detail ? buildMarkdown(detail.entry, detail.systemPrompt) : ""), [detail]);

  const copyAll = async () => {
    try { await navigator.clipboard.writeText(markdown); } catch { /* clipboard unavailable */ }
  };

  const download = () => {
    const blob = new Blob([markdown], { type: "text/markdown" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `9router-request-${entry?.id || "debug"}.md`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const clearAll = async () => {
    setBusy(true);
    try {
      await fetch("/api/request-debug", { method: "DELETE" });
      setEntries([]);
      setSelectedId(null);
      setDetail(null);
    } finally {
      setBusy(false);
    }
  };

  const filtered = visible.filter((e) => {
    if (statusFilter === "ok") return (e.status || 0) < 400;
    if (statusFilter === "err") return (e.status || 0) >= 400;
    return true;
  });

  const copyText = async (text) => { try { await navigator.clipboard.writeText(text); } catch { /* unavailable */ } };

  return (
    <div className="rd-root">
      <div className="rd-stats">
        {[
          ["lan", "Captured", stats.total, "requests stored"],
          ["error", "Errors", stats.errors, "status 400+"],
          ["timer", "Avg duration", `${stats.avg} ms`, "per request"],
          ["database", "Storage", "NDJSON", "data/request-debug.ndjson"],
        ].map(([icon, label, value, hint]) => (
          <div key={label} className="rd-stat">
            <span className="material-symbols-outlined rd-stat-icon">{icon}</span>
            <div>
              <span className="rd-stat-label">{label}</span>
              <strong className={label === "Errors" && stats.errors ? "rd-bad" : ""}>{value}</strong>
              <span className="rd-stat-hint">{hint}</span>
            </div>
          </div>
        ))}
      </div>

      <Card padding="sm" className="rd-list">
        <div className="rd-toolbar">
          <div className="rd-search">
            <span className="material-symbols-outlined">search</span>
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Filter by model, provider, status" />
          </div>
          <div className="rd-filters">
            {[["all", "All"], ["ok", "Success"], ["err", "Errors"]].map(([id, label]) => (
              <button key={id} type="button" className={statusFilter === id ? "is-active" : ""} onClick={() => setStatusFilter(id)}>{label}</button>
            ))}
          </div>
          <div className="rd-actions">
            <Button size="sm" variant="secondary" icon="refresh" onClick={load} loading={loading}>Refresh</Button>
            <Button size="sm" variant="ghost" icon="delete_sweep" onClick={clearAll} disabled={busy || !entries.length}>Clear</Button>
          </div>
        </div>

        <div className="rd-rows">
          {!filtered.length && !loading && (
            <p className="rd-empty">No requests match. Send one through 9router from any client.</p>
          )}
          {filtered.map((e) => (
            <button
              key={e.id}
              type="button"
              onClick={() => { setSelectedId(e.id); setOpenDetail(true); }}
              className={`rd-row ${selectedId === e.id && openDetail ? "is-active" : ""}`}
            >
              <span className={`rd-dot ${e.status >= 400 ? "is-bad" : "is-ok"}`} />
              <div className="rd-row-main">
                <div className="rd-row-top">
                  <span className="rd-model">{e.model || "unknown model"}</span>
                  <span className="rd-chip">{e.provider || "n/a"}</span>
                  {e.stream && <span className="rd-chip">stream</span>}
                </div>
                <div className="rd-row-meta">
                  <span>{fmtTime(e.at)}</span>
                  <span>{e.messageCount} msg</span>
                  <span>{e.durationMs} ms</span>
                </div>
              </div>
              <span className={`rd-badge ${e.status >= 400 ? "is-bad" : "is-ok"}`}>{e.status ?? "n/a"}</span>
              <span className="material-symbols-outlined rd-row-go">chevron_right</span>
            </button>
          ))}
        </div>
      </Card>

      {entry && openDetail && (
        <div className="rd-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) setOpenDetail(false); }}>
          <div className="rd-modal" role="dialog" aria-modal="true">
            <div className="rd-detail-head">
              <div className="rd-detail-id">
                <div className="rd-detail-title">
                  <span className={`rd-badge ${entry.status >= 400 ? "is-bad" : "is-ok"}`}>{entry.status ?? "n/a"}</span>
                  <p className="rd-mono">{entry.model || "unknown model"}</p>
                </div>
                <p className="rd-detail-path">{entry.method} {entry.path}</p>
              </div>
              <div className="rd-actions">
                <Button size="sm" variant="secondary" icon="content_copy" onClick={copyAll}>Copy full</Button>
                <Button size="sm" icon="download" onClick={download}>Download .md</Button>
                <button type="button" className="rd-close" onClick={() => setOpenDetail(false)} aria-label="Close">
                  <span className="material-symbols-outlined">close</span>
                </button>
              </div>
            </div>

            <div className="rd-metagrid">
              {[
                ["Provider", entry.provider || "n/a"],
                ["Duration", `${entry.durationMs} ms`],
                ["Messages", String(entry.body?.messages?.length || 0)],
                ["Captured", fmtTime(entry.at)],
              ].map(([k, v]) => (
                <div key={k} className="rd-metacell">
                  <span>{k}</span>
                  <strong>{v}</strong>
                </div>
              ))}
            </div>

            <div className="rd-tabs">
              {TABS.map((t) => (
                <button key={t.id} type="button" onClick={() => setTab(t.id)} className={tab === t.id ? "is-active" : ""}>
                  <span className="material-symbols-outlined">{t.icon}</span>
                  {t.label}
                </button>
              ))}
            </div>

            <div className="rd-body">
              {tab === "overview" && (
                <>
                  <div className="rd-block">
                    <div className="rd-block-head">
                      <p className="rd-label">System prompt</p>
                      <button type="button" onClick={() => copyText(detail?.systemPrompt || "")} title="Copy system prompt">
                        <span className="material-symbols-outlined">content_copy</span>
                      </button>
                    </div>
                    <pre className="rd-pre">
                      {detail?.systemPrompt?.slice(0, 2000) || "(none)"}
                      {(detail?.systemPrompt?.length || 0) > 2000 ? "\n…" : ""}
                    </pre>
                    {(detail?.systemPrompt?.length || 0) > 2000 && (
                      <p className="rd-hint">Truncated for display. Download .md for the complete text.</p>
                    )}
                  </div>
                  <div className="rd-block">
                    <div className="rd-block-head">
                      <p className="rd-label">Messages ({entry.body?.messages?.length || 0})</p>
                      <button type="button" onClick={() => copyText(JSON.stringify(entry.body?.messages ?? [], null, 2))} title="Copy messages">
                        <span className="material-symbols-outlined">content_copy</span>
                      </button>
                    </div>
                    <pre className="rd-pre">
                      {JSON.stringify(entry.body?.messages ?? [], null, 2).slice(0, 3000)}
                      {JSON.stringify(entry.body?.messages ?? []).length > 3000 ? "\n…" : ""}
                    </pre>
                  </div>
                </>
              )}

              {tab === "request" && (
                <div className="rd-block">
                  <div className="rd-block-head">
                    <p className="rd-label">Request body</p>
                    <button type="button" onClick={() => copyText(JSON.stringify(entry.body, null, 2))} title="Copy request body">
                      <span className="material-symbols-outlined">content_copy</span>
                    </button>
                  </div>
                  <pre className="rd-pre">{JSON.stringify(entry.body, null, 2).slice(0, 8000)}{JSON.stringify(entry.body).length > 8000 ? "\n…" : ""}</pre>
                </div>
              )}

              {tab === "response" && (
                <div className="rd-block">
                  <div className="rd-block-head">
                    <p className="rd-label">Response</p>
                    <button type="button" onClick={() => copyText(entry.responseText || "")} title="Copy response">
                      <span className="material-symbols-outlined">content_copy</span>
                    </button>
                  </div>
                  <pre className="rd-pre">{entry.responseText ? `${entry.responseText.slice(0, 8000)}${entry.responseText.length > 8000 ? "\n…" : ""}` : "(no response captured)"}</pre>
                </div>
              )}

              {tab === "headers" && (
                <div className="rd-block">
                  <div className="rd-block-head">
                    <p className="rd-label">Inbound headers (secrets redacted)</p>
                    <button type="button" onClick={() => copyText(JSON.stringify(entry.headers, null, 2))} title="Copy headers">
                      <span className="material-symbols-outlined">content_copy</span>
                    </button>
                  </div>
                  <pre className="rd-pre">{JSON.stringify(entry.headers, null, 2)}</pre>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
