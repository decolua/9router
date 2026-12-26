"use client";

// Host statistics for the Endpoint page: RAM, storage, CPU, uptime and the
// router process. Polls /api/host-stats every 10 seconds; CPU% is a delta
// between samples, so the first load shows n/a until the second sample arrives.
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

function tone(pct) {
  if (pct >= 85) return "coral";
  if (pct >= 65) return "yellow";
  return "mint";
}

function Meter({ label, usedText, freeText, percent }) {
  const safe = Math.min(100, Math.max(0, percent ?? 0));
  return (
    <div className="hs-meter">
      <div className="hs-meter-head">
        <span className="hs-label">{label}</span>
        <span className="hs-meter-pct">{Number.isFinite(percent) ? `${Math.round(safe)}%` : "n/a"}</span>
      </div>
      <div className="hs-track">
        <div className={`hs-fill hs-fill-${tone(safe)}`} style={{ width: `${Math.max(2, safe)}%` }} />
      </div>
      <div className="hs-meter-foot">
        <span>{usedText} used</span>
        <span>{freeText} free</span>
      </div>
    </div>
  );
}

function Stat({ label, value, note }) {
  return (
    <div className="hs-stat">
      <span className="hs-label">{label}</span>
      <span className="hs-value">{value}</span>
      {note ? <span className="hs-note">{note}</span> : null}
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

  const mem = stats?.memory;
  const storage = stats?.storage;
  const cpu = stats?.cpu;
  return (
    <Card className="hs-card">
      <div className="hs-head">
        <span className="hs-mark" aria-hidden="true" />
        <h2 className="hs-title">Host Statistics</h2>
        {stats?.platform ? <span className="hs-platform">{stats.platform}</span> : null}
      </div>

      {error ? <p className="hs-error">{error}</p> : null}

      <div className="hs-meters">
        <Meter
          label="Memory (RAM)"
          usedText={mem ? fmtBytes(mem.used) : "n/a"}
          freeText={mem ? fmtBytes(mem.free) : "n/a"}
          percent={mem?.usedPercent}
        />
        <Meter
          label="Storage"
          usedText={storage ? fmtBytes(storage.used) : "n/a"}
          freeText={storage ? fmtBytes(storage.free) : "n/a"}
          percent={storage?.usedPercent}
        />
      </div>

      <div className="hs-grid">
        <Stat label="CPU usage" value={cpu?.usagePercent == null ? "n/a" : `${cpu.usagePercent}%`} />
        <Stat
          label="Load average"
          value={cpu ? cpu.loadavg.map((l) => l.toFixed(2)).join(" / ") : "n/a"}
        />
        <Stat
          label="Cores"
          value={cpu ? `${cpu.cores}` : "n/a"}
          note={cpu?.model || undefined}
        />
        <Stat label="Uptime" value={fmtUptime(stats?.uptimeSeconds)} />
        <Stat label="Process RSS" value={stats ? fmtBytes(stats.process.rss) : "n/a"} />
        <Stat label="Heap used" value={stats ? fmtBytes(stats.process.heapUsed) : "n/a"} />
        <Stat label="Node" value={stats ? stats.process.nodeVersion : "n/a"} />
        <Stat label="PID" value={stats ? stats.process.pid : "n/a"} />
      </div>
    </Card>
  );
}
