"use client";

import { useEffect, useState } from "react";
import { Card } from "@/shared/components";

function fmtDuration(ms) {
  if (ms >= 3600000) return `${(ms / 3600000).toFixed(1)}h`;
  if (ms >= 60000) return `${Math.round(ms / 60000)}m`;
  return `${Math.round(ms / 1000)}s`;
}

// Cooldown history for one provider (last 7 days). Renders nothing when empty.
export default function CooldownHistory({ providerId, connections = [] }) {
  const [events, setEvents] = useState([]);

  useEffect(() => {
    if (!providerId) return;
    fetch(`/api/providers/${encodeURIComponent(providerId)}/cooldowns?limit=50`)
      .then((r) => r.json())
      .then((d) => setEvents(d.events || []))
      .catch(() => {});
  }, [providerId]);

  if (!events.length) return null;

  const names = Object.fromEntries(connections.map((c) => [c.id, c.name || c.email || c.displayName || c.id.slice(0, 8)]));

  return (
    <Card>
      <h2 className="text-lg font-semibold mb-1">Cooldown history</h2>
      <p className="text-xs text-text-muted mb-3">Last 7 days, newest first</p>
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="text-text-muted text-left">
            <tr>
              <th className="py-1 pr-3 font-medium">When</th>
              <th className="py-1 pr-3 font-medium">Connection</th>
              <th className="py-1 pr-3 font-medium">Model</th>
              <th className="py-1 pr-3 font-medium">Status</th>
              <th className="py-1 pr-3 font-medium">Duration</th>
              <th className="py-1 pr-3 font-medium">Source</th>
              <th className="py-1 font-medium">Reason</th>
            </tr>
          </thead>
          <tbody>
            {events.map((e) => (
              <tr key={e.id} className="border-t border-border align-top">
                <td className="py-1 pr-3 whitespace-nowrap">{new Date(e.createdAt).toLocaleString()}</td>
                <td className="py-1 pr-3 whitespace-nowrap">{names[e.connectionId] || e.connectionId.slice(0, 8)}</td>
                <td className="py-1 pr-3 whitespace-nowrap">{e.model || "all"}</td>
                <td className="py-1 pr-3">{e.status ?? ""}</td>
                <td className="py-1 pr-3 whitespace-nowrap">{fmtDuration(e.durationMs || 0)}</td>
                <td className="py-1 pr-3 whitespace-nowrap">{e.source}</td>
                <td className="py-1 break-words max-w-[28rem]">{e.reason}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}
