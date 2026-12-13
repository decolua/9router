// Host statistics for the dashboard endpoint page — RAM, storage, CPU, uptime.
// Host-level info: only password/SSO dashboard sessions may read it; an API-key
// session is a delegation of model access, not of infra visibility.
import os from "node:os";
import fs from "node:fs";
import { NextResponse } from "next/server";
import { getSessionContext } from "@/lib/auth/dashboardPermissions";

export const dynamic = "force-dynamic";

// CPU% is a delta against the previous poll, so the dashboard's 10s interval
// gives real utilization. The very first call has no baseline yet (null).
let lastCpuSample = null;

function cpuSample() {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    idle += cpu.times.idle;
    total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq;
  }
  return { idle, total };
}

function cpuPercent() {
  const now = cpuSample();
  if (!lastCpuSample) {
    lastCpuSample = now;
    return null;
  }
  const idleDelta = now.idle - lastCpuSample.idle;
  const totalDelta = now.total - lastCpuSample.total;
  lastCpuSample = now;
  if (totalDelta <= 0) return null;
  return Math.round((1 - idleDelta / totalDelta) * 1000) / 10;
}

export async function GET() {
  try {
    const ctx = await getSessionContext();
    if (!ctx.session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (ctx.session.role === "apikey") {
      return NextResponse.json({ error: "Host stats require a password sign-in" }, { status: 403 });
    }

    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = totalMem - freeMem;

    const statfs = await fs.promises.statfs("/").catch(() => null);
    const storage = statfs
      ? {
          total: statfs.blocks * statfs.bsize,
          used: (statfs.blocks - statfs.bfree) * statfs.bsize,
          free: statfs.bavail * statfs.bsize,
          usedPercent: Math.round(((statfs.blocks - statfs.bfree) / statfs.blocks) * 1000) / 10,
        }
      : null;

    const mem = process.memoryUsage();
    return NextResponse.json({
      memory: {
        total: totalMem,
        used: usedMem,
        free: freeMem,
        usedPercent: Math.round((usedMem / totalMem) * 1000) / 10,
      },
      storage,
      cpu: {
        cores: os.cpus().length,
        model: os.cpus()[0]?.model?.trim() || null,
        loadavg: os.loadavg(),
        usagePercent: cpuPercent(),
      },
      uptimeSeconds: Math.round(os.uptime()),
      process: {
        pid: process.pid,
        rss: mem.rss,
        heapUsed: mem.heapUsed,
        nodeVersion: process.version,
      },
      platform: `${os.type()} ${os.release()} ${os.arch()}`,
      timestamp: Date.now(),
    });
  } catch (err) {
    return NextResponse.json({ error: err?.message || "Failed to read host stats" }, { status: 500 });
  }
}
