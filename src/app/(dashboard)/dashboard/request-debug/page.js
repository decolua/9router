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

  return (
    <div className="rd-root">
      <div className="rd-head">
        <div>
          <h1>
            <span className="material-symbols-outlined">bug_report</span>
            Request Debug
          </h1>
          <p>Full capture of every routed request: system prompt, messages, headers and response.</p>
        </div>
        <div className="rd-actions">
          <Button size="sm" variant="secondary" icon="refresh" onClick={load} loading={loading}>Refresh</Button>
          <Button size="sm" variant="ghost" icon="delete_sweep" onClick={clearAll} disabled={busy || !entries.length}>Clear</Button>
        </div>
      </div>

      <div className="rd-stats">
        <div className="rd-stat"><span>Captured</span><strong>{stats.total}</strong></div>
        <div className="rd-stat"><span>Errors</span><strong className={stats.errors ? "rd-bad" : ""}>{stats.errors}</strong></div>
        <div className="rd-stat"><span>Avg duration</span><strong>{stats.avg} ms</strong></div>
        <div className="rd-stat"><span>Storage</span><strong className="rd-mono">data/request-debug.ndjson</strong></div>
      </div>

      <div className="rd-split">
        <Card padding="sm" className="rd-list">
          <div className="rd-search">
            <span className="material-symbols-outlined">search</span>
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Filter by model, provider, status" />
          </div>
          <div className="rd-rows">
            {!visible.length && !loading && (
              <p className="rd-empty">No requests yet. Send one through 9router from any client.</p>
            )}
            {visible.map((e) => (
              <button
                key={e.id}
                type="button"
                onClick={() => setSelectedId(e.id)}
                className={`rd-row ${selectedId === e.id ? "is-active" : ""}`}
              >
                <div className="rd-row-top">
                  <span className="rd-model">{e.model || "unknown model"}</span>
                  <span className={`rd-status ${e.status >= 400 ? "rd-bad" : ""}`}>{e.status ?? "n/a"}</span>
                </div>
                <div className="rd-row-meta">
                  <span>{e.provider || "n/a"}</span>
                  <span>{fmtTime(e.at)}</span>
                  {e.stream && <span>stream</span>}
                  <span>{e.messageCount} msg</span>
                  <span>{e.durationMs} ms</span>
                </div>
              </button>
            ))}
          </div>
        </Card>

        <div className="rd-detail">
          {!entry && (
            <Card className="rd-placeholder">
              <span className="material-symbols-outlined">ads_click</span>
              <p>Select a request to inspect the full payload.</p>
            </Card>
          )}

          {entry && (
            <>
              <Card padding="sm" className="rd-detail-head">
                <div className="rd-detail-id">
                  <p className="rd-mono">{entry.model}</p>
                  <div className="rd-row-meta">
                    <span>{entry.provider}</span>
                    <span>{entry.method} {entry.path}</span>
                    <span>{entry.durationMs} ms</span>
                    {entry.stream && <span>streamed</span>}
                  </div>
                </div>
                <div className="rd-actions">
                  <Button size="sm" variant="secondary" icon="content_copy" onClick={copyAll}>Copy full</Button>
                  <Button size="sm" icon="download" onClick={download}>Download .md</Button>
                </div>
              </Card>

              <div className="rd-tabs">
                {TABS.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setTab(t.id)}
                    className={tab === t.id ? "is-active" : ""}
                  >
                    <span className="material-symbols-outlined">{t.icon}</span>
                    {t.label}
                  </button>
                ))}
              </div>

              {tab === "overview" && (
                <Card padding="sm" className="rd-block">
                  <p className="rd-label">System prompt</p>
                  <pre className="rd-pre">
                    {detail?.systemPrompt?.slice(0, 2000) || "(none)"}
                    {(detail?.systemPrompt?.length || 0) > 2000 ? "\n…" : ""}
                  </pre>
                  {(detail?.systemPrompt?.length || 0) > 2000 && (
                    <p className="rd-hint">Truncated for display. Copy full or Download .md for the complete text.</p>
                  )}
                  <p className="rd-label">Messages ({entry.body?.messages?.length || 0})</p>
                  <pre className="rd-pre">
                    {JSON.stringify(entry.body?.messages ?? [], null, 2).slice(0, 3000)}
                    {JSON.stringify(entry.body?.messages ?? []).length > 3000 ? "\n…" : ""}
                  </pre>
                </Card>
              )}

              {tab === "request" && (
                <Card padding="sm" className="rd-block">
                  <p className="rd-label">Request body</p>
                  <pre className="rd-pre">{JSON.stringify(entry.body, null, 2).slice(0, 8000)}{JSON.stringify(entry.body).length > 8000 ? "\n…" : ""}</pre>
                </Card>
              )}

              {tab === "response" && (
                <Card padding="sm" className="rd-block">
                  <p className="rd-label">Response</p>
                  <pre className="rd-pre">{entry.responseText ? `${entry.responseText.slice(0, 8000)}${entry.responseText.length > 8000 ? "\n…" : ""}` : "(no response captured)"}</pre>
                </Card>
              )}

              {tab === "headers" && (
                <Card padding="sm" className="rd-block">
                  <p className="rd-label">Inbound headers (secrets redacted)</p>
                  <pre className="rd-pre">{JSON.stringify(entry.headers, null, 2)}</pre>
                </Card>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
