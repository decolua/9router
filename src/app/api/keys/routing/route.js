import { getProviderConnections, getSettings } from "@/lib/localDb";
import { AI_PROVIDERS } from "@/shared/constants/providers.js";
import { ROUTING_DEFAULTS, validDefaults } from "@/shared/utils/accountRouting.js";
import { quotaSnapshot } from "@/sse/services/routingQuota.js";

// Admin editor: never send raw credential rows or OAuth responses to the client.
export async function GET(request) {
  const [connections, settings] = await Promise.all([getProviderConnections(), getSettings()]);
  const defaults = validDefaults(settings.accountRouting) ? settings.accountRouting : ROUTING_DEFAULTS;
  const quotaId = new URL(request.url).searchParams.get("quota");
  if (quotaId) {
    const conn = connections.find(c => c.id === quotaId && c.isActive && c.provider === "codex");
    if (!conn) return Response.json({ error: "Active Codex account required." }, { status: 400 });
    const snapshot = await quotaSnapshot(conn, defaults.ttlSeconds);
    const windows = Object.entries(snapshot?.usage?.quotas || {}).map(([name, w]) => ({
      name, remaining: w.remaining, resetAt: w.resetAt,
    }));
    return Response.json({ checkedAt: snapshot?.checkedAt, windows, limited: snapshot?.usage?.limitReached });
  }
  const accounts = connections.map(c => ({
    id: c.id, provider: c.provider, active: c.isActive, sharing: c.sharing,
    name: c.displayName || c.name || c.email || c.id.slice(0, 8),
  }));
  const providers = [...new Set([...accounts.map(c => c.provider), ...Object.keys(AI_PROVIDERS)])].sort();
  return Response.json({ accounts, providers, defaults });
}
