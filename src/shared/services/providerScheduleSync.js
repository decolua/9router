// Mirrors each connection's active-window schedule into its `isActive` flag.
//
// Routing filters connections by `isActive` in SQL, so the switch has to land
// in the DB — not only in the request-time check (which covers the minute a
// tick misses). Only connections the scheduler itself switched off are
// re-enabled: `scheduleDisabled` is the marker, so a connection the user
// manually deactivated outside the window stays deactivated.
//
// During a blocked window the schedule wins over a manual toggle; turn the
// schedule off in the UI to regain manual control.

import { getProviderConnections, updateProviderConnection } from "@/lib/localDb";
import { getConnectionSchedule, isProviderScheduleBlocked } from "@/shared/services/providerSchedule";

const TICK_MS = 30 * 1000;

// Survive Next.js hot reload — one timer per server process.
const g = (global.__providerScheduleSync ??= {
  interval: null,
  running: false,
  lastTickAt: 0,
});

export async function syncProviderSchedules(nowMs = Date.now()) {
  if (g.running) return 0;
  g.running = true;
  let changed = 0;

  try {
    const connections = await getProviderConnections();
    for (const connection of connections) {
      const schedule = getConnectionSchedule(connection);
      if (!schedule) continue;

      const blocked = isProviderScheduleBlocked(schedule, nowMs);

      if (blocked && connection.isActive !== false) {
        await updateProviderConnection(connection.id, {
          isActive: false,
          scheduleDisabled: true,
          scheduleDisabledAt: new Date(nowMs).toISOString(),
          scheduleDisabledReason: "active-window",
        });
        changed += 1;
        console.log(`[ProviderSchedule] ${connection.provider}/${connection.id.slice(0, 8)} disabled by schedule`);
        continue;
      }

      if (!blocked && connection.scheduleDisabled === true) {
        await updateProviderConnection(connection.id, {
          isActive: true,
          scheduleDisabled: false,
        });
        changed += 1;
        console.log(`[ProviderSchedule] ${connection.provider}/${connection.id.slice(0, 8)} re-enabled by schedule`);
      }
    }
  } catch (error) {
    console.log("[ProviderSchedule] sync failed:", error.message);
  } finally {
    g.running = false;
    g.lastTickAt = nowMs;
  }

  return changed;
}

export function startProviderScheduleSync() {
  if (g.interval) return;
  g.interval = setInterval(() => {
    syncProviderSchedules().catch(() => {});
  }, TICK_MS);
  if (g.interval.unref) g.interval.unref();
  syncProviderSchedules().catch(() => {});
}

export function stopProviderScheduleSync() {
  if (!g.interval) return;
  clearInterval(g.interval);
  g.interval = null;
}

export function isProviderScheduleSyncRunning() {
  return Boolean(g.interval);
}
