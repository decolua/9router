// Server-side Quota poller: polls usage for active Connections on a schedule
// (even with the dashboard closed) and fires a webhook alert when a Quota drops
// to/below the threshold. State is in-memory only.
// ponytail: state lost on restart → a still-low Quota may alert once more; persist when quota-aware routing lands.
import { getSettings, getProviderConnections } from "@/lib/localDb";
import { USAGE_SUPPORTED_PROVIDERS, USAGE_APIKEY_PROVIDERS } from "@/shared/constants/providers";
import { sendAlert } from "@/lib/alerts.js";

const TICK_MS = 60 * 1000;
const DEFAULT_INTERVAL_MIN = 5;
const DEFAULT_THRESHOLD = 5;
// Providers whose usage endpoint rate-limits: never poll more often than this.
const MIN_INTERVAL_MS = { claude: 10 * 60 * 1000 };

const g = (global.__quotaPoller ??= {
  interval: null,
  running: false,
  lastPolledAt: {}, // connectionId → ms
  alerted: {},      // `${connectionId}:${quotaName}` → resetAt marker of the window already alerted
});

function num(v) {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

// Remaining % of one Quota entry, or null when it can't be judged.
export function remainingPercent(q) {
  if (!q || typeof q !== "object" || q.unlimited === true) return null;
  const pct = num(q.remainingPercentage);
  if (pct !== null) return pct;
  const total = num(q.total);
  if (!total || total <= 0) return null;
  const remaining = num(q.remaining);
  if (remaining !== null) return (remaining / total) * 100;
  const used = num(q.used);
  return used === null ? null : Math.max(0, ((total - used) / total) * 100);
}

// Pure: decide which Quotas need an alert and update the dedupe map in place.
// Alerts once per Quota window; re-arms when resetAt changes or the Quota recovers above threshold.
export function evaluateQuotas(connectionId, quotas, threshold, alerted) {
  const hits = [];
  for (const [name, q] of Object.entries(quotas || {})) {
    const pct = remainingPercent(q);
    if (pct === null) continue;
    const key = `${connectionId}:${name}`;
    if (pct > threshold) { delete alerted[key]; continue; }
    const marker = q.resetAt || "none";
    if (alerted[key] === marker) continue;
    alerted[key] = marker;
    hits.push({ name, pct, resetAt: q.resetAt || null });
  }
  return hits;
}

function connLabel(c) {
  return c.name?.trim() || c.email?.trim() || c.displayName?.trim() || c.id.slice(0, 8);
}

async function pollOne(conn, threshold, state) {
  // Lazy import: the route module pulls the executor graph; keep boot light.
  const { fetchConnectionUsage } = await import("@/app/api/usage/[connectionId]/route.js");
  const { status, body } = await fetchConnectionUsage(conn);
  if (status !== 200 || !body?.quotas) return;
  for (const hit of evaluateQuotas(conn.id, body.quotas, threshold, state.alerted)) {
    const reset = hit.resetAt ? `, resets ${new Date(hit.resetAt).toISOString()}` : "";
    await sendAlert(
      "quota_low",
      `${conn.provider}/${connLabel(conn)} quota "${hit.name}" at ${hit.pct.toFixed(0)}% remaining${reset}`,
      { connectionId: conn.id, provider: conn.provider, quota: hit.name, remainingPercent: hit.pct, resetAt: hit.resetAt },
    );
  }
}

export async function runQuotaPollTick(state = g) {
  if (state.running) return;
  state.running = true;
  try {
    const settings = await getSettings();
    if (settings.quotaPollEnabled !== true) return; // opt-in
    const intervalMs = Math.max(1, num(settings.quotaPollIntervalMin) ?? DEFAULT_INTERVAL_MIN) * 60 * 1000;
    const threshold = num(settings.alertQuotaThreshold) ?? DEFAULT_THRESHOLD;
    const disabled = new Set(settings.quotaPollDisabledProviders || []);
    const eligible = new Set([...USAGE_SUPPORTED_PROVIDERS, ...USAGE_APIKEY_PROVIDERS]);

    const conns = await getProviderConnections({ isActive: true });
    const now = Date.now();
    // Sequential on purpose: free-tier providers fingerprint bursts.
    for (const conn of conns) {
      if (!eligible.has(conn.provider) || disabled.has(conn.provider)) continue;
      const due = Math.max(intervalMs, MIN_INTERVAL_MS[conn.provider] || 0);
      if (now - (state.lastPolledAt[conn.id] || 0) < due) continue;
      state.lastPolledAt[conn.id] = now;
      try {
        await pollOne(conn, threshold, state);
      } catch (e) {
        console.warn(`[QuotaPoller] ${conn.provider}:${conn.id.slice(0, 8)}: ${e.message}`);
      }
    }
  } catch (e) {
    console.warn("[QuotaPoller] tick error:", e.message);
  } finally {
    state.running = false;
  }
}

// Ticks every minute and reads settings each tick, so config changes apply without restart.
export function startQuotaPoller() {
  if (g.interval) return;
  g.interval = setInterval(() => { runQuotaPollTick().catch(() => {}); }, TICK_MS);
  g.interval.unref?.();
  console.log("[QuotaPoller] started");
}
