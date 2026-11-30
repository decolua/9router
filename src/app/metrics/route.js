// Prometheus scrape endpoint. Hand-rolled text exposition (no client lib) so the
// image does not grow a dependency for ~60 lines of counters.
import { getAdapter } from "@/lib/db/driver.js";
import { getOverheadStats } from "open-sse/utils/overheadTracker.js";

export const dynamic = "force-dynamic";

const esc = (v) => String(v).replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');

function line(name, value, labels = null, help = null, type = "gauge") {
  const out = [];
  if (help) out.push(`# HELP ${name} ${help}`);
  out.push(`# TYPE ${name} ${type}`);
  const lbl = labels && Object.keys(labels).length
    ? `{${Object.entries(labels).map(([k, v]) => `${k}="${esc(v)}"`).join(",")}}`
    : "";
  out.push(`${name}${lbl} ${Number.isFinite(Number(value)) ? Number(value) : 0}`);
  return out.join("\n");
}

export async function GET() {
  const db = await getAdapter();
  const since = new Date(Date.now() - 86400000).toISOString();
  const blocks = [];

  const totals = db.get(
    `SELECT COUNT(*) AS requests, COALESCE(SUM(cost),0) AS cost,
            COALESCE(SUM(promptTokens),0) AS prompt, COALESCE(SUM(completionTokens),0) AS completion
       FROM usageHistory WHERE timestamp >= ?`,
    [since]
  ) || {};
  blocks.push(line("9router_requests_24h", totals.requests || 0, null, "Requests recorded in the last 24h", "gauge"));
  blocks.push(line("9router_cost_usd_24h", totals.cost || 0, null, "Spend in USD over the last 24h", "gauge"));
  blocks.push(line("9router_tokens_prompt_24h", totals.prompt || 0, null, "Prompt tokens in the last 24h", "counter"));
  blocks.push(line("9router_tokens_completion_24h", totals.completion || 0, null, "Completion tokens in the last 24h", "counter"));

  const errors = db.get(
    `SELECT COUNT(*) AS c FROM usageHistory WHERE timestamp >= ? AND status NOT LIKE '2%'`,
    [since]
  ) || {};
  blocks.push(line("9router_errors_24h", errors.c || 0, null, "Failed requests in the last 24h", "gauge"));

  const live = db.get("SELECT COUNT(*) AS c FROM apiKeys WHERE isActive = 1") || {};
  blocks.push(line("9router_api_keys_active", live.c || 0, null, "Active API keys", "gauge"));
  const combos = db.get("SELECT COUNT(*) AS c FROM combos") || {};
  blocks.push(line("9router_combos", combos.c || 0, null, "Configured combos", "gauge"));

  for (const r of db.all(
    `SELECT provider, COUNT(*) AS requests, COALESCE(SUM(cost),0) AS cost
       FROM usageHistory WHERE timestamp >= ? GROUP BY provider`,
    [since]
  )) {
    blocks.push(line("9router_provider_requests_24h", r.requests, { provider: r.provider || "unknown" }));
    blocks.push(line("9router_provider_cost_usd_24h", r.cost, { provider: r.provider || "unknown" }));
  }

  const stats = getOverheadStats();
  for (const [phase, s] of Object.entries(stats.phases)) {
    blocks.push(line("9router_phase_p90_ms", s.p90 ?? 0, { phase }));
    blocks.push(line("9router_phase_p99_ms", s.p99 ?? 0, { phase }));
    blocks.push(line("9router_phase_samples", s.count, { phase }));
  }
  blocks.push(line("9router_phase_reservoir_size", stats.window, null, "Max samples retained per phase"));

  return new Response(blocks.join("\n") + "\n", {
    headers: { "Content-Type": "text/plain; version=0.0.4; charset=utf-8", "Cache-Control": "no-store" },
  });
}
