"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Card from "@/shared/components/Card";
import Button from "@/shared/components/Button";
function formatDateTime(iso) {
  try {
    return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    return iso;
  }
}

function buildMarkdown(entry, systemPrompt) {
  const lines = [];
  lines.push(`# 9router request ${entry.id}`);
  lines.push("");
  lines.push(`- **Time:** ${entry.at}`);
  lines.push(`- **Provider:** ${entry.provider || ","}`);
  lines.push(`- **Model:** ${entry.model || ","}`);
  lines.push(`- **Path:** ${entry.method} ${entry.path || ","}`);
  lines.push(`- **Status:** ${entry.status ?? ","} (${entry.durationMs} ms${entry.stream ? ", streamed" : ""})`);
  lines.push("");
  lines.push("## System prompt");
  lines.push("");
  lines.push("```text");
  lines.push(systemPrompt || "(none)");
  lines.push("```");
  lines.push("");
  lines.push("## Request body");
  lines.push("");
  lines.push("```json");
  lines.push(JSON.stringify(entry.body, null, 2));
  lines.push("```");
  lines.push("");
  lines.push("## Inbound headers");
  lines.push("");
  lines.push("```json");
  lines.push(JSON.stringify(entry.headers, null, 2));
  lines.push("```");
  if (entry.responseText) {
    lines.push("");
    lines.push("## Response");
    lines.push("");
    lines.push("```text");
    lines.push(entry.responseText);
    lines.push("```");
  }
  if (entry.error) {
    lines.push("");
    lines.push("## Error");
    lines.push("");
    lines.push("```text");
    lines.push(entry.error);
    lines.push("```");
  }
  return lines.join("\n");
}

export default function RequestDebugPage() {
  const [entries, setEntries] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [detail, setDetail] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/request-debug", { cache: "no-store" });
      const data = await res.json();
      setEntries(data.entries || []);
      if (!selectedId && data.entries?.length) setSelectedId(data.entries[0].id);
    } finally {
      setLoading(false);
    }
  }, [selectedId]);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    if (!selectedId) { setDetail(null); return; }
    let alive = true;
    fetch(`/api/request-debug/${selectedId}`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (alive) setDetail(d); })
      .catch(() => {});
    return () => { alive = false; };
  }, [selectedId]);

  const markdown = useMemo(
    () => (detail ? buildMarkdown(detail.entry, detail.systemPrompt) : ""),
    [detail]
  );

  const copyAll = async () => {
    try {
      await navigator.clipboard.writeText(markdown);
    } catch { /* clipboard unavailable */ }
  };

  const download = () => {
    const blob = new Blob([markdown], { type: "text/markdown" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `9router-request-${detail?.entry?.id || "debug"}.md`;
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

  const entry = detail?.entry;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold flex items-center gap-2">
            <span className="material-symbols-outlined text-primary">bug_report</span>
            Request Debug
          </h1>
          <p className="text-sm text-text-muted mt-1">
            Every routed request, captured in full, system prompt, messages, headers and response.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="secondary" icon="refresh" onClick={load} loading={loading}>Refresh</Button>
          <Button variant="ghost" icon="delete_sweep" onClick={clearAll} disabled={busy || !entries.length}>Clear</Button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[320px_minmax(0,1fr)]">
        <Card padding="sm" className="flex min-h-[240px] flex-col gap-2 overflow-y-auto max-h-[76vh]">
          <span className="text-[11px] font-semibold uppercase tracking-wide text-text-muted">Requests ({entries.length})</span>
          {!entries.length && !loading && (
            <p className="text-sm text-text-muted py-6 text-center">
              No requests captured yet. Send one through 9router from Codex or any client.
            </p>
          )}
          {entries.map((e) => (
            <button
              key={e.id}
              type="button"
              onClick={() => setSelectedId(e.id)}
              className={`w-full text-left rounded-[10px] px-3 py-2 transition-colors ${
                selectedId === e.id ? "bg-surface-3" : "hover:bg-surface-2"
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-medium truncate">{e.model || "unknown model"}</span>
                <span className={`text-[11px] font-mono ${e.status && e.status >= 400 ? "text-danger" : "text-text-muted"}`}>
                  {e.status ?? ","}
                </span>
              </div>
              <div className="mt-0.5 flex items-center gap-2 text-[11px] text-text-muted">
                <span>{e.provider || ","}</span>
                <span>·</span>
                <span>{formatDateTime(e.at)}</span>
                {e.stream && (<><span>·</span><span>stream</span></>)}
                <span>·</span>
                <span>{e.messageCount} msg</span>
              </div>
            </button>
          ))}
        </Card>

        <div className="flex min-w-0 flex-col gap-4">
          {!entry && (
            <Card className="flex items-center justify-center min-h-[200px] text-sm text-text-muted">
              Select a request to inspect its full payload.
            </Card>
          )}
          {entry && (
            <>
              <Card padding="sm" className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-text-muted">
                  <span className="font-mono">{entry.model}</span>
                  <span>{entry.provider}</span>
                  <span>{entry.method} {entry.path}</span>
                  <span>status {entry.status ?? ","}</span>
                  <span>{entry.durationMs} ms</span>
                  {entry.stream && <span>streamed</span>}
                </div>
                <div className="flex items-center gap-2">
                  <Button size="sm" variant="secondary" icon="content_copy" onClick={copyAll}>Copy full</Button>
                  <Button size="sm" icon="download" onClick={download}>Download .md</Button>
                </div>
              </Card>

              <Card padding="sm" className="flex flex-col gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-wide text-text-muted">System prompt</span>
                <pre className="max-h-[180px] overflow-hidden whitespace-pre-wrap break-words rounded-lg bg-surface-2 p-3 text-xs font-mono relative">
                  {detail?.systemPrompt?.slice(0, 1800) || "(none)"}
                  {(detail?.systemPrompt?.length || 0) > 1800 ? "\n…" : ""}
                </pre>
                {(detail?.systemPrompt?.length || 0) > 1800 && (
                  <span className="text-[11px] text-text-muted">
                    Truncated for display, use Copy full or Download .md for the complete prompt.
                  </span>
                )}
              </Card>

              <Card padding="sm" className="flex flex-col gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-wide text-text-muted">Messages</span>
                <pre className="max-h-[260px] overflow-hidden whitespace-pre-wrap break-words rounded-lg bg-surface-2 p-3 text-xs font-mono">
                  {JSON.stringify(entry.body?.messages ?? [], null, 2).slice(0, 2600)}
                  {JSON.stringify(entry.body?.messages ?? []).length > 2600 ? "\n…" : ""}
                </pre>
              </Card>

              <Card padding="sm" className="flex flex-col gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-wide text-text-muted">Other request fields</span>
                <pre className="max-h-[200px] overflow-hidden whitespace-pre-wrap break-words rounded-lg bg-surface-2 p-3 text-xs font-mono">
                  {JSON.stringify(
                    Object.fromEntries(
                      Object.entries(entry.body || {}).filter(([k]) => !["messages", "system"].includes(k))
                    ),
                    null,
                    2
                  )}
                </pre>
              </Card>

              {entry.responseText && (
                <Card padding="sm" className="flex flex-col gap-2">
                  <span className="text-[11px] font-semibold uppercase tracking-wide text-text-muted">Response</span>
                  <pre className="max-h-[220px] overflow-hidden whitespace-pre-wrap break-words rounded-lg bg-surface-2 p-3 text-xs font-mono">
                    {entry.responseText.slice(0, 2400)}
                    {entry.responseText.length > 2400 ? "\n…" : ""}
                  </pre>
                </Card>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
