"use client";

// Host statistics card for the Endpoint page: RAM, storage, CPU, uptime and
// the router process itself. Polls /api/host-stats every 10 seconds; the
// server computes CPU% as a delta between polls, so the first load shows "—"
// until the second sample arrives.
import { useEffect, useState } from "react";
import { Card } from "@/shared/components";

const GB = 1024 ** 3;

function fmtBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "n/a";
  if (bytes >= GB) return `${(bytes / GB).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${bytes} B`;
}

function fmtUptime(seconds) {
  if (!Number.isFinite(seconds)) return "n/a";
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return d > 0 ? `${d}d ${h}h` : `${h}h ${m}m`;
}

function usageColor(pct) {
  if (pct >= 85) return "bg-red-500";
  if (pct >= 65) return "bg-amber-500";
  return "bg-emerald-500";
}

function UsageBar({ label, usedText, freeText, percent }) {
  const safe = Math.min(100, Math.max(0, percent ?? 0));
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-sm font-medium">{label}</span>
        <span className="text-[12px] text-[var(--color-text-muted)]">
          {usedText} used · {freeText} free
        </span>
      </div>
      <div className="h-2 w-full overflow-hidden rounded-full bg-surface-2">
        <div className={`h-full rounded-full ${usageColor(safe)}`} style={{ width: `${Math.max(2, safe)}%` }} />
      </div>
      <span className="text-[11px] text-[var(--color-text-muted)]">{safe}% used</span>
    </div>
  );
}

function Stat({ label, value }) {
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-[11px] uppercase tracking-wide text-[var(--color-text-muted)]">{label}</span>
      <span className="text-sm font-medium">{value}</span>
    </div>
  );
}

export default function HostStatsCard() {
  const [stats, setStats] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const res = await fetch("/api/host-stats", { cache: "no-store" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (alive) {
          setStats(data);
          setError("");
        }
      } catch (err) {
        if (alive) setError(err?.message || "Failed to load host stats");
      }
    };
    load();
    const timer = setInterval(load, 10000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, []);

  if (error) {
    return (
      <Card>
        <h2 className="text-lg font-semibold mb-2 flex items-center gap-2">
          <span className="material-symbols-outlined text-primary">monitoring</span>
          Host Statistics
        </h2>
        <p className="text-sm text-red-500">{error}</p>
      </Card>
    );
  }

  const mem = stats?.memory;
  const storage = stats?.storage;
  const cpu = stats?.cpu;

  return (
    <Card>
      <h2 className="text-lg font-semibold mb-4 flex items-center gap-2">
        <span className="material-symbols-outlined text-primary">monitoring</span>
        Host Statistics
        {stats?.platform && (
          <span className="ml-auto text-[11px] font-normal text-[var(--color-text-muted)]">{stats.platform}</span>
        )}
      </h2>

      <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
        <UsageBar
          label="Memory (RAM)"
          usedText={mem ? fmtBytes(mem.used) : "n/a"}
          freeText={mem ? fmtBytes(mem.free) : "n/a"}
          percent={mem?.usedPercent}
        />
        <UsageBar
          label="Storage"
          usedText={storage ? fmtBytes(storage.used) : "n/a"}
          freeText={storage ? fmtBytes(storage.free) : "n/a"}
          percent={storage?.usedPercent}
        />
      </div>

      <div className="mt-5 grid grid-cols-2 gap-4 sm:grid-cols-4">
        <Stat
          label="CPU usage"
          value={cpu?.usagePercent == null ? "n/a" : `${cpu.usagePercent}%`}
        />
        <Stat
          label="Load average"
          value={cpu ? cpu.loadavg.map((l) => l.toFixed(2)).join(" / ") : "n/a"}
        />
        <Stat
          label="Cores"
          value={cpu ? `${cpu.cores}${cpu.model ? ` · ${cpu.model}` : ""}` : "n/a"}
        />
        <Stat label="Uptime" value={fmtUptime(stats?.uptimeSeconds)} />
        <Stat label="Router process RSS" value={stats ? fmtBytes(stats.process.rss) : "n/a"} />
        <Stat label="Heap used" value={stats ? fmtBytes(stats.process.heapUsed) : "n/a"} />
        <Stat label="Node" value={stats ? stats.process.nodeVersion : "n/a"} />
        <Stat label="PID" value={stats ? stats.process.pid : "n/a"} />
      </div>
    </Card>
  );
}
