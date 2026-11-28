// Auto-prune for provider connections that are provably dead.
//
// Runs from instrumentation (server start) every PRUNE_INTERVAL_MS, but only
// when the operator opted in from Dashboard → Experiments (`autoPruneDeadEnabled`).
// Off by default: deleting credentials is destructive and must never be a
// surprise. A failure here is logged and swallowed so the scheduler survives.
import * as log from "@/sse/utils/logger.js";

const PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const FIRST_RUN_DELAY_MS = 5 * 60 * 1000;

let started = false;

async function runOnce() {
  try {
    const { getSettings } = await import("@/lib/localDb");
    const settings = await getSettings();
    if (!settings?.autoPruneDeadEnabled) return;
    const { pruneDeadProviderConnections } = await import("@/lib/db/repos/connectionsRepo.js");
    const { count, removed } = await pruneDeadProviderConnections({ includeWeb: true });
    if (count > 0) {
      log.info("PRUNE", `auto-pruned ${count} dead connection(s): ${removed.map((r) => r.provider).join(", ")}`);
      const { recordSecurityEvent } = await import("@/lib/db/repos/securityLogRepo.js");
      await recordSecurityEvent({
        type: "connections.prune_dead",
        severity: "info",
        path: "auto",
        status: 200,
        detail: `auto-pruned ${count} connection(s)`,
      });
    }
  } catch (error) {
    log.warn("PRUNE", `auto-prune failed: ${error?.message || error}`);
  }
}

export function startAutoPrune() {
  if (started) return;
  started = true;
  const first = setTimeout(runOnce, FIRST_RUN_DELAY_MS);
  first.unref?.();
  const timer = setInterval(runOnce, PRUNE_INTERVAL_MS);
  timer.unref?.();
}
