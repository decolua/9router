"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import { Card, Button } from "@/shared/components";
import { CONSOLE_LOG_CONFIG } from "@/shared/constants/config";

const BOTTOM_THRESHOLD_PX = 36;

const GREEN = "text-[#23D18B]";
const YELLOW = "text-[#E5E510]";
const RED = "text-[#F87171]";
const MAGENTA = "text-[#D9A9EC]";
const MUTED = "text-[#9CA3AF]";

const LEVEL_COLORS = {
  log: GREEN,
  info: GREEN,
  warn: YELLOW,
  error: RED,
  debug: MAGENTA,
};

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
  const [isAtBottom, setIsAtBottom] = useState(true);
  const [unreadCount, setUnreadCount] = useState(0);
  const logRef = useRef(null);
  const isAtBottomRef = useRef(true);
  const shouldScrollInitRef = useRef(true);

  const checkIfAtBottom = useCallback(() => {
    const el = logRef.current;
    if (!el) return true;
    return el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_THRESHOLD_PX;
  }, []);

  const scrollToBottom = useCallback((behavior = "smooth") => {
    const el = logRef.current;
    if (!el) return;
    const prefersReduced =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
    el.scrollTo({
      top: el.scrollHeight,
      behavior: prefersReduced ? "auto" : behavior,
    });
    isAtBottomRef.current = true;
    setIsAtBottom(true);
    setUnreadCount(0);
  }, []);

  const handleScroll = useCallback(() => {
    const atBottom = checkIfAtBottom();
    isAtBottomRef.current = atBottom;
    setIsAtBottom(atBottom);
    if (atBottom) {
      setUnreadCount(0);
    }
  }, [checkIfAtBottom]);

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
        shouldScrollInitRef.current = true;
        setUnreadCount(0);
        setLogs(msg.logs.slice(-CONSOLE_LOG_CONFIG.maxLines));
      } else if (msg.type === "line") {
        setLogs((prev) => {
          const next = [...prev, msg.line];
          return next.length > CONSOLE_LOG_CONFIG.maxLines ? next.slice(-CONSOLE_LOG_CONFIG.maxLines) : next;
        });
        if (!isAtBottomRef.current) {
          setUnreadCount((c) => c + 1);
        }
      } else if (msg.type === "lines") {
        const added = Array.isArray(msg.lines) ? msg.lines.length : 0;
        setLogs((prev) => {
          const next = [...prev, ...msg.lines];
          return next.length > CONSOLE_LOG_CONFIG.maxLines ? next.slice(-CONSOLE_LOG_CONFIG.maxLines) : next;
        });
        if (!isAtBottomRef.current && added > 0) {
          setUnreadCount((c) => c + added);
        }
      } else if (msg.type === "clear") {
        setLogs([]);
        setUnreadCount(0);
        isAtBottomRef.current = true;
        setIsAtBottom(true);
      }
    };

    es.onerror = () => setConnected(false);

    return () => es.close();
  }, []);

  // Only auto-scroll on initial load or when the user is already near the bottom.
  useEffect(() => {
    const el = logRef.current;
    if (!el) return;
    if (shouldScrollInitRef.current) {
      el.scrollTop = el.scrollHeight;
      shouldScrollInitRef.current = false;
      isAtBottomRef.current = true;
      setIsAtBottom(true);
      return;
    }
    if (isAtBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [logs]);

  const showJumpButton = !isAtBottom || unreadCount > 0;
  const hasUnread = unreadCount > 0;
  const unreadLabel = unreadCount > 99 ? "99+" : String(unreadCount);

  return (
    <div className="">
      <Card>
        <div className="flex items-center justify-between gap-3 px-4 pt-3 pb-2">
          <div className="flex items-center gap-2 text-xs text-text-muted min-w-0">
            <span
              className={`size-2 rounded-full shrink-0 ${
                connected
                  ? "bg-emerald-500 animate-pulse motion-reduce:animate-none"
                  : "bg-red-500"
              }`}
              aria-hidden="true"
            />
            <span className="truncate">
              {connected ? "Live" : "Disconnected"}
              {!isAtBottom && !hasUnread ? " · Scroll paused" : ""}
              {hasUnread ? ` · ${unreadLabel} new` : ""}
            </span>
          </div>
          <Button size="sm" variant="outline" icon="delete" onClick={handleClear}>
            Clear
          </Button>
        </div>
        <div className="relative">
          <div
            ref={logRef}
            onScroll={handleScroll}
            role="log"
            aria-live="polite"
            className="bg-[#38383A] rounded-b-[14px] p-4 pb-16 text-xs font-mono h-[calc(100dvh-14rem)] min-h-[280px] overflow-y-auto overflow-x-auto overscroll-contain"
          >
            {logs.length === 0 ? (
              <span className={MUTED}>No console logs yet.</span>
            ) : (
              <div className="space-y-0.5 break-words">
                {logs.map((entry, i) => (
                  <div key={i}>{renderEntry(entry)}</div>
                ))}
              </div>
            )}
          </div>

          {/* Floating scroll-to-bottom button with new-log glow & unread count */}
          <button
            type="button"
            onClick={() => scrollToBottom("smooth")}
            aria-label={
              hasUnread
                ? `Scroll to latest logs (${unreadCount} new)`
                : "Scroll to latest logs"
            }
            aria-hidden={!showJumpButton}
            tabIndex={showJumpButton ? 0 : -1}
            className={[
              "absolute bottom-4 right-5 z-10 size-11 rounded-full flex items-center justify-center",
              "border backdrop-blur-md transition-all duration-200 cursor-pointer",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-[#38383A]",
              showJumpButton
                ? "opacity-100 scale-100 pointer-events-auto"
                : "opacity-0 scale-90 pointer-events-none",
              hasUnread
                ? "bg-surface/95 border-primary/80 text-primary ring-2 ring-primary/35 shadow-[0_0_20px_rgba(249,115,22,0.55)] animate-pulse motion-reduce:animate-none"
                : "bg-surface/85 border-border text-text-main hover:border-primary/50 hover:text-primary shadow-lg",
            ].join(" ")}
          >
            <span className="material-symbols-outlined text-[24px] leading-none" aria-hidden="true">
              keyboard_arrow_down
            </span>
            {hasUnread && (
              <span
                className="absolute -top-1.5 -right-1.5 min-w-[20px] h-5 px-1.5 rounded-full bg-primary text-[10px] font-bold leading-none text-zinc-950 flex items-center justify-center shadow-md border border-surface"
                aria-hidden="true"
              >
                {unreadLabel}
              </span>
            )}
          </button>
        </div>
      </Card>
    </div>
  );
}
