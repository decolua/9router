"use client";

import { useState, useEffect, useRef } from "react";
import { Card, Button } from "@/shared/components";
import { CONSOLE_LOG_CONFIG } from "@/shared/constants/config";

// NestJS ConsoleLogger palette: log=green, warn=yellow, error=red,
// debug=magenta. Hues follow the VS Code terminal, with lightness tuned for
// the panel, which stays gray in both themes (so no dark: variants here).
const GREEN = "text-[#23D18B]";
const YELLOW = "text-[#E5E510]";
const RED = "text-[#F87171]";
const MAGENTA = "text-[#D9A9EC]";
const MUTED = "text-[#9CA3AF]";

// Keyed by the console method that emitted the line (see consoleLogBuffer).
const LEVEL_COLORS = {
  log: GREEN,
  info: GREEN,
  warn: YELLOW,
  error: RED,
  debug: MAGENTA,
};

// The [Context] tag has one color whatever the level. Nest uses yellow, but that
// reads as a warning here, so use a soft cyan (Nest's verbose hue, unused above).
const CONTEXT_COLOR = "text-[#7FB4CA]";

// "[12:34:56] " | symbols before the tag | "[CONTEXT]" | message
const LINE_RE = /^(\[\d{1,2}:\d{2}:\d{2}\]\s*)?(?:([^\w[\]]*)(\[[A-Za-z][^\]\n]*\]))?([\s\S]*)$/;

function renderEntry({ line, level }) {
  const [, time, symbol, context, message] = line.match(LINE_RE);
  return (
    <span className={LEVEL_COLORS[level] || LEVEL_COLORS.log}>
      {time && <span className={MUTED}>{time}</span>}
      {symbol}
      {context && <span className={CONTEXT_COLOR}>{context}</span>}
      {message}
    </span>
  );
}

export default function ConsoleLogClient() {
  const [logs, setLogs] = useState([]);
  const [connected, setConnected] = useState(false);
  const logRef = useRef(null);

  const handleClear = async () => {
    try {
      await fetch("/api/translator/console-logs", { method: "DELETE" });
      // UI cleared via SSE "clear" event
    } catch (err) {
      console.error("Failed to clear console logs:", err);
    }
  };

  useEffect(() => {
    const es = new EventSource("/api/translator/console-logs/stream");

    es.onopen = () => setConnected(true);

    es.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.type === "init") {
        setLogs(msg.logs.slice(-CONSOLE_LOG_CONFIG.maxLines));
      } else if (msg.type === "line") {
        setLogs((prev) => {
          const next = [...prev, msg.line];
          return next.length > CONSOLE_LOG_CONFIG.maxLines ? next.slice(-CONSOLE_LOG_CONFIG.maxLines) : next;
        });
      } else if (msg.type === "lines") {
        setLogs((prev) => {
          const next = [...prev, ...msg.lines];
          return next.length > CONSOLE_LOG_CONFIG.maxLines ? next.slice(-CONSOLE_LOG_CONFIG.maxLines) : next;
        });
      } else if (msg.type === "clear") {
        setLogs([]);
      }
    };

    es.onerror = () => setConnected(false);

    return () => es.close();
  }, []);

  // Auto-scroll to bottom on new logs
  useEffect(() => {
    if (!logRef.current) return;
    logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [logs]);

  return (
    <div className="">
      <Card>
        <div className="flex items-center justify-end px-4 pt-3 pb-2">
          <Button size="sm" variant="outline" icon="delete" onClick={handleClear}>
            Clear
          </Button>
        </div>
        <div
          ref={logRef}
          role="log" aria-live="polite" className="bg-[#38383A] rounded-b-[14px] p-4 text-xs font-mono h-[calc(100dvh-14rem)] min-h-[280px] overflow-y-auto"
        >
          {logs.length === 0 ? (
            <span className={MUTED}>No console logs yet.</span>
          ) : (
            <div className="space-y-0.5">
              {logs.map((entry, i) => (
                <div key={i}>{renderEntry(entry)}</div>
              ))}
            </div>
          )}
        </div>
      </Card>
    </div>
  );
}
