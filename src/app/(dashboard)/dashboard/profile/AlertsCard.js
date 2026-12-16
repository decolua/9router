"use client";

import { useEffect, useState } from "react";
import { Card, Button, Toggle, Input } from "@/shared/components";

// Self-contained: loads/saves its own settings keys so profile/page.js only needs one import line.
export default function AlertsCard() {
  const [s, setS] = useState(null);
  const [status, setStatus] = useState({ type: "", message: "" });
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    fetch("/api/settings").then((r) => r.json()).then((d) => setS({
      quotaPollEnabled: d.quotaPollEnabled !== false,
      quotaPollIntervalMin: d.quotaPollIntervalMin ?? 5,
      alertQuotaThreshold: d.alertQuotaThreshold ?? 5,
      alertWebhookUrl: d.alertWebhookUrl || "",
      quotaPollDisabledProviders: (d.quotaPollDisabledProviders || []).join(", "),
    })).catch(() => setStatus({ type: "error", message: "Failed to load settings" }));
  }, []);

  const save = async (patch) => {
    setS((prev) => ({ ...prev, ...patch }));
    const res = await fetch("/api/settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    setStatus(res.ok ? { type: "success", message: "Saved" } : { type: "error", message: "Save failed" });
  };

  const saveNumber = (key, min, max) => (e) => {
    const n = Math.min(max, Math.max(min, parseInt(e.target.value, 10) || min));
    save({ [key]: n });
  };

  const sendTest = async () => {
    setBusy(true);
    try {
      const res = await fetch("/api/alerts/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: s.alertWebhookUrl }),
      });
      const r = await res.json();
      setStatus(r.ok ? { type: "success", message: "Test sent" } : { type: "error", message: `Test failed: ${r.error || `HTTP ${r.status}`}` });
    } finally {
      setBusy(false);
    }
  };

  if (!s) return null;

  return (
    <Card>
      <div className="flex items-center gap-3 mb-4">
        <div className="p-2 rounded-lg bg-amber-500/10 text-amber-500 shrink-0">
          <span className="material-symbols-outlined text-[20px]">notifications_active</span>
        </div>
        <h3 className="text-base sm:text-lg font-semibold">Quota alerts</h3>
      </div>

      <div className="flex flex-col gap-4">
        <div className="flex items-start sm:items-center justify-between gap-4">
          <div className="flex-1 min-w-0">
            <p className="font-medium text-sm sm:text-base">Background quota polling</p>
            <p className="text-xs sm:text-sm text-text-muted">
              Check quota of active connections even when the dashboard is closed
            </p>
          </div>
          <Toggle checked={s.quotaPollEnabled} onChange={(v) => save({ quotaPollEnabled: v })} />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Input
            label="Poll every (minutes)"
            type="number"
            min={1}
            max={1440}
            defaultValue={s.quotaPollIntervalMin}
            onBlur={saveNumber("quotaPollIntervalMin", 1, 1440)}
            hint="Claude is never polled more often than every 10 minutes"
          />
          <Input
            label="Alert at remaining (%)"
            type="number"
            min={0}
            max={100}
            defaultValue={s.alertQuotaThreshold}
            onBlur={saveNumber("alertQuotaThreshold", 0, 100)}
          />
        </div>

        <Input
          label="Skip providers"
          placeholder="e.g. opencode-zen, qoder"
          defaultValue={s.quotaPollDisabledProviders}
          onBlur={(e) => save({ quotaPollDisabledProviders: e.target.value.split(",").map((x) => x.trim()).filter(Boolean) })}
          hint="Comma-separated provider IDs that background polling should never call"
        />

        <div className="flex flex-col sm:flex-row gap-2 sm:items-end">
          <Input
            className="flex-1"
            label="Webhook URL"
            type="url"
            placeholder="https://hooks.slack.com/… or https://discord.com/api/webhooks/…"
            value={s.alertWebhookUrl}
            onChange={(e) => setS((prev) => ({ ...prev, alertWebhookUrl: e.target.value }))}
            onBlur={(e) => save({ alertWebhookUrl: e.target.value.trim() })}
            hint="Alerts on low quota, cooldowns ≥ 30 min, and combos failing on all targets"
          />
          <Button variant="secondary" onClick={sendTest} disabled={busy || !s.alertWebhookUrl}>
            Send test
          </Button>
        </div>

        {status.message && (
          <p role="status" className={`text-xs ${status.type === "error" ? "text-red-500" : "text-green-600"}`}>
            {status.message}
          </p>
        )}
      </div>
    </Card>
  );
}
