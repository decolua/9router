"use client";

import { useState, useEffect, useCallback, useReducer } from "react";

function timeAgo(timestamp) {
  const diff = Math.floor((Date.now() - new Date(timestamp)) / 1000);
  if (!Number.isFinite(diff) || diff < 0) return "-";
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

const tickSubscribers = new Set();
let tickInterval = null;

function subscribeTick(notify) {
  tickSubscribers.add(notify);
  if (!tickInterval) {
    tickInterval = setInterval(() => {
      for (const subscriber of tickSubscribers) subscriber();
    }, 1000);
  }
  return () => {
    tickSubscribers.delete(notify);
    if (!tickSubscribers.size && tickInterval) {
      clearInterval(tickInterval);
      tickInterval = null;
    }
  };
}

function TimeAgo({ timestamp }) {
  const [, tick] = useReducer((n) => n + 1, 0);
  useEffect(() => subscribeTick(tick), []);
  return <>{timeAgo(timestamp)}</>;
}

function fmt(n) {
  const value = Number(n || 0);
  if (!Number.isFinite(value)) return "0";
  return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value);
}

export default function RequestLogger() {
  const [requests, setRequests] = useState([]);
  const [loading, setLoading] = useState(true);

  const fetchLogs = useCallback(async (showLoading = true) => {
    if (showLoading) setLoading(true);
    try {
      const res = await fetch("/api/usage/request-logs", { cache: "no-store" });
      if (res.ok) {
        const data = await res.json();
        setRequests(Array.isArray(data) ? data : []);
      }
    } catch (error) {
      console.error("Failed to fetch logs:", error);
    } finally {
      if (showLoading) setLoading(false);
    }
  }, []);

  useEffect(() => { fetchLogs(); }, [fetchLogs]);
  useEffect(() => {
    const interval = setInterval(() => fetchLogs(false), 3000);
    return () => clearInterval(interval);
  }, [fetchLogs]);

  return (
    <section className="rr-card" aria-label="Recent Requests">
      <header className="rr-head">
        <span>Recent Requests</span>
      </header>
      {loading && requests.length === 0 ? (
        <div className="rr-empty">Loading...</div>
      ) : !requests.length ? (
        <div className="rr-empty">No requests yet.</div>
      ) : (
        <div className="rr-scroll">
          <table className="rr-table">
            <thead>
              <tr>
                <th className="rr-dot-col" />
                <th>Model</th>
                <th className="rr-num">In / Out</th>
                <th className="rr-num">When</th>
              </tr>
            </thead>
            <tbody>
              {requests.map((r, i) => {
                const ok = !r.status || r.status === "ok" || r.status === "success";
                return (
                  <tr key={`${r.timestamp || r.ts}-${i}`}>
                    <td className="rr-dot-col">
                      <span className={`rr-dot ${ok ? "is-ok" : "is-bad"}`} />
                    </td>
                    <td className="rr-model" title={r.model}>{r.model}</td>
                    <td className="rr-num rr-io">
                      <span className="rr-in">{fmt(r.sent)}↑</span>{" "}
                      <span className="rr-out">{fmt(r.received)}↓</span>
                    </td>
                    <td className="rr-num rr-when"><TimeAgo timestamp={r.timestamp || r.ts} /></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
