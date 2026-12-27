"use client";

import { useState, useEffect, useRef, useMemo, useCallback } from "react";
import { uiConfirm } from "@/shared/ui/dialogBus";
import { Card, Button, Badge, SegmentedControl, PageShell } from "@/shared/components";
import { CONSOLE_LOG_CONFIG } from "@/shared/constants/appConfig";
import { stripEmoji } from "@/shared/utils/plainText";

function parseTime(value) {
  if (!value) return 0;
  const text = String(value);
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) {
    const iso = Date.parse(text);
    if (!Number.isNaN(iso)) return iso;
  }
  // Console lines carry a wall-clock time only; anchor them to today so the
  // merged timeline stays sortable against full ISO timestamps from error records.
  const m = text.match(/(\d{1,2}):(\d{2}):(\d{2})/);
  if (m) {
    const d = new Date();
    d.setHours(Number(m[1]), Number(m[2]), Number(m[3]), 0);
    return d.getTime();
  }
  return 0;
}

function parseConsoleItem(line, index) {
  let tag = "LOG";
  let variant = "default";
  let level = "info";

  if (line.includes("[ERROR]") || line.includes("✗") || line.includes("Error:") || line.includes("FAILED")) {
    tag = "ERROR";
    variant = "error";
    level = "errors";
  } else if (line.includes("[WARN]") || line.includes("⚠️")) {
    tag = "WARN";
    variant = "warning";
    level = "warnings";
  } else if (line.includes("[INFO]") || line.includes("▶") || line.includes("ℹ️")) {
    tag = "INFO";
    variant = "primary";
    level = "info";
  } else if (line.includes("[DB]")) {
    tag = "DATABASE";
    variant = "primary";
    level = "info";
  } else if (line.includes("[SYS]") || line.includes("[ROUTER]")) {
    tag = "SYSTEM";
    variant = "default";
    level = "info";
  } else if (line.includes("✓") || line.includes("done") || line.includes("SUCCESS")) {
    tag = "SUCCESS";
    variant = "success";
    level = "info";
  }

  const tsMatch = line.match(/^(\d{4}-\d{2}-\d{2}T[\d:.]+Z?|\d{2}:\d{2}:\d{2})/);
  const timestamp = tsMatch ? tsMatch[1] : "";
  return {
    id: `console-${index}`,
    source: "console",
    index,
    raw: line,
    tag,
    variant,
    level,
    timestamp,
    time: parseTime(timestamp),
    searchText: line.toLowerCase(),
  };
}

function parseErrorItem(log, index) {
  const code = Number(log.statusCode) || 500;
  const detail = `${log.provider || "gateway"}/${log.model || "none"}: ${log.errorMessage || ""}`;
  return {
    id: `error-${log.id ?? index}`,
    source: "error",
    log,
    code,
    tag: `${code} ${code >= 500 ? "SERVER" : code === 429 ? "RATE" : "AUTH"}`,
    variant: code >= 500 ? "error" : code === 429 ? "warning" : "primary",
    level: "errors",
    timestamp: log.timestamp || "",
    time: parseTime(log.timestamp),
    searchText: `${log.errorMessage || ""} ${log.provider || ""} ${log.model || ""} ${code}`.toLowerCase(),
  };
}

export default function LogsClient() {
  const [consoleLogs, setConsoleLogs] = useState([]);
  const [consoleConnected, setConsoleConnected] = useState(false);
  const [errorLogs, setErrorLogs] = useState([]);
  const [errorsLoading, setErrorsLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [level, setLevel] = useState("all");
  const [autoScroll, setAutoScroll] = useState(true);
  const [expandedIds, setExpandedIds] = useState(new Set());
  const [copiedId, setCopiedId] = useState(null);
  const streamRef = useRef(null);

  useEffect(() => {
    const es = new EventSource("/api/translator/console-logs/stream");
    es.onopen = () => setConsoleConnected(true);
    es.onmessage = (e) => {
      try {
        const msg = JSON.parse(e.data);
        if (msg.type === "init") {
          setConsoleLogs((msg.logs || []).slice(-CONSOLE_LOG_CONFIG.maxLines));
        } else if (msg.type === "line") {
          setConsoleLogs((prev) => [...prev, msg.line].slice(-CONSOLE_LOG_CONFIG.maxLines));
        } else if (msg.type === "lines") {
          setConsoleLogs((prev) => [...prev, ...(msg.lines || [])].slice(-CONSOLE_LOG_CONFIG.maxLines));
        } else if (msg.type === "clear") {
          setConsoleLogs([]);
        }
      } catch {
        /* fail open */
      }
    };
    es.onerror = () => setConsoleConnected(false);
    return () => es.close();
  }, []);

  const fetchErrorLogs = useCallback(async () => {
    try {
      const res = await fetch("/api/error-logs", { cache: "no-store" });
      if (res.ok) {
        const data = await res.json();
        setErrorLogs(data.logs || []);
      }
    } catch (err) {
      console.error("Failed to load error logs:", err);
    } finally {
      setErrorsLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchErrorLogs();
    const interval = setInterval(() => { if (!document.hidden) fetchErrorLogs(); }, 8000);
    return () => clearInterval(interval);
  }, [fetchErrorLogs]);

  const unified = useMemo(() => {
    const items = [
      ...consoleLogs.map(parseConsoleItem),
      ...errorLogs.map(parseErrorItem),
    ];
    return items.sort((a, b) => a.time - b.time || a.id.localeCompare(b.id));
  }, [consoleLogs, errorLogs]);

  const metrics = useMemo(() => {
    let records = 0;
    let errors = 0;
    let warnings = 0;
    let lines = 0;
    for (const item of unified) {
      if (item.source === "error") records++;
      else lines++;
      if (item.level === "errors") errors++;
      if (item.level === "warnings") warnings++;
    }
    return { total: unified.length, records, errors, warnings, lines };
  }, [unified]);

  const filtered = useMemo(() => {
    const term = query.trim().toLowerCase();
    return unified.filter((item) => {
      if (level === "records" && item.source !== "error") return false;
      if (level !== "all" && level !== "records" && item.level !== level) return false;
      return !term || item.searchText.includes(term);
    });
  }, [unified, level, query]);

  useEffect(() => {
    if (!autoScroll || !streamRef.current) return;
    streamRef.current.scrollTop = streamRef.current.scrollHeight;
  }, [filtered, autoScroll]);

  const copyText = (text, id) => {
    navigator.clipboard.writeText(text);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 2000);
  };

  const formatItem = (item) => {
    if (item.source === "error") {
      const l = item.log;
      return `[${l.timestamp || ""}] [${item.code}] ${l.provider || "gateway"}/${l.model || "none"}: ${l.errorMessage || ""}${l.stack ? `\n\nStack:\n${l.stack}` : ""}`;
    }
    return item.raw;
  };

  const handleCopyAll = () => copyText(filtered.map(formatItem).join("\n"), "all");

  const handleClearAll = async () => {
    if (!(await uiConfirm("Clear all console output and recorded error entries?"))) return;
    try {
      await Promise.all([
        fetch("/api/translator/console-logs", { method: "DELETE" }),
        fetch("/api/error-logs", { method: "DELETE" }),
      ]);
      setConsoleLogs([]);
      setErrorLogs([]);
    } catch (err) {
      console.error("Failed to clear logs:", err);
    }
  };

  const toggleExpand = (id) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <PageShell width="full" className="min-w-0">
      <div className="flex flex-col gap-5 max-w-6xl">
        <Card padding="xs" className="flex flex-col">
        </Card>

        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Card padding="xs" className="flex flex-col">
            <span className="text-[11px] text-text-muted uppercase font-medium tracking-wide">Entries</span>
            <span className="text-xl font-bold text-text-main font-mono mt-0.5">{metrics.total}</span>
          </Card>
          <Card padding="xs" className="flex flex-col">
            <span className="text-[11px] text-danger uppercase font-medium tracking-wide">Errors</span>
            <span className="text-xl font-bold text-danger font-mono mt-0.5">{metrics.errors}</span>
          </Card>
          <Card padding="xs" className="flex flex-col">
            <span className="text-[11px] text-warning uppercase font-medium tracking-wide">Warnings</span>
            <span className="text-xl font-bold text-warning font-mono mt-0.5">{metrics.warnings}</span>
          </Card>
          <Card padding="xs" className="flex flex-col">
            <span className="text-[11px] text-primary uppercase font-medium tracking-wide">Stream</span>
            <div className="flex items-center gap-1.5 mt-1">
              <span className={`size-2 rounded-full ${consoleConnected ? "bg-success" : "bg-danger"}`} />
              <span className="text-sm font-bold text-text-main font-mono">
                {consoleConnected ? "Connected" : "Offline"}
              </span>
            </div>
          </Card>
        </div>

        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
          <div className="relative flex-1 sm:max-w-sm">
            <span className="material-symbols-outlined pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[18px] text-text-muted">
              find_in_page
            </span>
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter by message, provider, model, or status..."
              className="w-full rounded-[10px] border border-border-subtle bg-surface-2 py-2 pl-9 pr-8 text-xs text-text-main placeholder-text-muted/60 focus:outline-none font-sans"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery("")}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-text-muted hover:text-text-main p-0.5"
              >
                <span className="material-symbols-outlined text-[15px]">cancel</span>
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <SegmentedControl
              size="sm"
              options={[
                { value: "all", label: `All (${metrics.total})` },
                { value: "errors", label: `Errors (${metrics.errors})` },
                { value: "warnings", label: `Warn (${metrics.warnings})` },
                { value: "records", label: `Records (${metrics.records})` },
              ]}
              value={level}
              onChange={setLevel}
            />
            <Button
              size="sm"
              variant={autoScroll ? "primary" : "outline"}
              onClick={() => setAutoScroll(!autoScroll)}
              icon={autoScroll ? "south" : "pause_circle"}
            >
              {autoScroll ? "Auto-scroll" : "Paused"}
            </Button>
            {metrics.total > 0 && (
              <>
                <Button
                  size="sm"
                  variant="outline"
                  icon={copiedId === "all" ? "task_alt" : "file_copy"}
                  onClick={handleCopyAll}
                >
                  {copiedId === "all" ? "Copied" : "Copy"}
                </Button>
                <Button size="sm" variant="danger" icon="delete_sweep" onClick={handleClearAll}>
                  Clear
                </Button>
              </>
            )}
            <Button size="sm" variant="ghost" icon="sync" onClick={fetchErrorLogs} title="Refresh" />
          </div>
        </div>

        <Card padding="none" className="overflow-hidden">
          <div ref={streamRef} className="max-h-[calc(100dvh-340px)] overflow-y-auto divide-y divide-border-subtle">
            {errorsLoading ? (
              <div className="py-16 text-center text-xs text-text-muted">Loading merged log stream...</div>
            ) : filtered.length === 0 ? (
              <div className="py-16 text-center text-xs text-text-muted">
                {unified.length === 0 ? "No console output or error records logged." : "No entries match the filter."}
              </div>
            ) : (
              filtered.map((item) => {
                const expanded = expandedIds.has(item.id);
                return (
                  <div key={item.id} className="p-3.5 text-xs transition-colors hover:bg-surface-2/40">
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex items-start gap-2.5 flex-1 min-w-0">
                        <Badge variant={item.variant} size="sm" className="mt-0.5 shrink-0 font-mono">
                          {item.tag}
                        </Badge>
                        <div className="flex-1 min-w-0">
                          <div className="flex flex-wrap items-center gap-2 text-[11px] text-text-muted font-mono">
                            <span className="font-semibold text-text-main">
                              {item.source === "error" ? "Error record" : "Console"}
                            </span>
                            {item.timestamp && <span>{item.timestamp}</span>}
                            {item.source === "console" && <span>Line #{item.index + 1}</span>}
                            {item.source === "error" && (item.log.provider || item.log.model) && (
                              <span className="text-primary font-semibold">
                                {item.log.provider ? `${item.log.provider}/` : ""}{item.log.model || ""}
                              </span>
                            )}
                          </div>
                          {item.source === "error" ? (
                            <div className="mt-1 text-sm text-text-main font-medium break-words leading-relaxed font-sans">
                              {item.log.errorMessage}
                            </div>
                          ) : (
                            <div className="mt-1 font-mono text-xs text-text-main break-words whitespace-pre-wrap leading-relaxed select-text">
                              {stripEmoji(item.raw)}
                            </div>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => copyText(formatItem(item), item.id)}
                          className="size-8 rounded-lg text-text-muted hover:text-text-main transition-colors"
                          title="Copy entry"
                        >
                          <span className="material-symbols-outlined text-[16px]">
                            {copiedId === item.id ? "task_alt" : "file_copy"}
                          </span>
                        </button>
                        {item.source === "error" && item.log.stack && (
                          <button
                            type="button"
                            onClick={() => toggleExpand(item.id)}
                            className="size-8 rounded-lg text-text-muted hover:text-text-main transition-colors"
                            title={expanded ? "Hide stack" : "View stack"}
                          >
                            <span className="material-symbols-outlined text-[16px]">
                              {expanded ? "keyboard_arrow_up" : "keyboard_arrow_down"}
                            </span>
                          </button>
                        )}
                      </div>
                    </div>

                    {expanded && item.source === "error" && item.log.stack && (
                      <div className="mt-2.5 p-3 rounded-[var(--r-control)] bg-surface-2 text-text-main font-mono text-[11px] overflow-x-auto whitespace-pre-wrap border border-border-subtle">
                        <div className="text-[10px] text-text-muted uppercase tracking-wider mb-1 font-sans font-semibold">
                          Stack Trace
                        </div>
                        {item.log.stack}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </Card>
      </div>
    </PageShell>
  );
}
