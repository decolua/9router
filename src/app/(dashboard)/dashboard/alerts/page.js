"use client";

import { useCallback, useEffect, useState } from "react";
import { Card, Badge, Button, Select } from "@/shared/components";

const EVENT_LABELS = {
  quota_low: { label: "Low quota", variant: "warning" },
  cooldown: { label: "Long cooldown", variant: "error" },
  combo_failed: { label: "Combo failed", variant: "error" },
};
const FILTERS = [{ value: "all", label: "All alerts" }, ...Object.entries(EVENT_LABELS).map(([value, { label }]) => ({ value, label }))];

function deliveryBadge(delivery) {
  if (delivery === "sent") return <Badge variant="success" size="sm">Sent to webhook</Badge>;
  if (delivery === "no-webhook") return <Badge size="sm">No webhook set</Badge>;
  return <Badge variant="error" size="sm" title={delivery}>Webhook failed</Badge>;
}

export default function AlertsPage() {
  const [events, setEvents] = useState(null);
  const [filter, setFilter] = useState("all");
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/alerts?limit=200${filter !== "all" ? `&event=${filter}` : ""}`);
      const d = await res.json();
      if (!res.ok) throw new Error(d.error || `HTTP ${res.status}`);
      setEvents(d.events);
      setError("");
    } catch (e) {
      setError(e.message);
    }
  }, [filter]);

  useEffect(() => {
    const first = setTimeout(load, 0);
    const t = setInterval(load, 30000);
    return () => { clearTimeout(first); clearInterval(t); };
  }, [load]);

  return (
    <div className="flex flex-col gap-6">
      <Card>
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
          <p className="text-xs text-text-muted">
            Last 7 days. Configure the webhook and thresholds in Settings → Quota alerts.
          </p>
          <div className="flex gap-2 items-center">
            <Select options={FILTERS} value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="" aria-label="Filter alerts" />
            <Button variant="secondary" onClick={load}>Refresh</Button>
          </div>
        </div>

        {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
        {events && !events.length && (
          <p className="text-sm text-text-muted py-8 text-center">No alerts yet. Quiet is good.</p>
        )}

        {!!events?.length && (
          <ul className="flex flex-col divide-y divide-border">
            {events.map((e) => {
              const meta = EVENT_LABELS[e.event] || { label: e.event, variant: "default" };
              return (
                <li key={e.id} className="py-3 flex flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant={meta.variant} size="sm">{meta.label}</Badge>
                    {deliveryBadge(e.delivery)}
                    <span className="text-xs text-text-muted ml-auto whitespace-nowrap">
                      {new Date(e.createdAt).toLocaleString()}
                    </span>
                  </div>
                  <p className="text-sm break-words">{e.message}</p>
                </li>
              );
            })}
          </ul>
        )}
      </Card>
    </div>
  );
}
