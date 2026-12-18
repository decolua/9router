import { NextResponse } from "next/server";
import REGISTRY from "open-sse/providers/registry/index.js";
import { getProviderNodes, getProviderConnections, getCombos } from "@/models";
import { buildKnownPrefixes } from "@/shared/utils/deadModels";
import { resolveProviderId } from "@/shared/constants/providers";
import { pingModelFirstToken } from "@/app/api/models/test/ping";
import { classifyStatic, classifyProbe, collapseProviderFailures } from "@/shared/utils/comboProbe";

export const dynamic = "force-dynamic";

const MAX_MODELS = 64;
const CONCURRENCY = 6;

async function pMap(items, mapper, concurrency) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await mapper(items[idx]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

// POST /api/combos/probe-models  { models: string[], quick?: boolean }
// quick=true -> static resolution only (no tokens spent).
// Client batches long lists; one request is capped at MAX_MODELS.
export async function POST(request) {
  try {
    const body = await request.json().catch(() => ({}));
    const models = Array.isArray(body?.models) ? body.models.filter((m) => typeof m === "string") : [];
    if (models.length > MAX_MODELS) {
      return NextResponse.json({ error: `At most ${MAX_MODELS} models per request` }, { status: 400 });
    }

    const [nodes, connections, combos] = await Promise.all([
      getProviderNodes(), getProviderConnections(), getCombos(),
    ]);

    const ctx = {
      knownPrefixes: buildKnownPrefixes(REGISTRY, nodes),
      resolveProviderId,
      activeProviders: new Set((connections || []).filter((c) => c?.isActive !== false && c.provider).map((c) => c.provider)),
      nodePrefixes: new Set((nodes || []).flatMap((n) => [n.id, n.prefix]).filter(Boolean)),
      noAuthPrefixes: new Set(REGISTRY.filter((r) => r.noAuth).flatMap((r) => [r.id, r.alias, r.uiAlias]).filter(Boolean)),
      comboNames: new Set((combos || []).map((c) => c.name)),
    };

    const results = await pMap(models, async (model) => {
      const pre = classifyStatic(model, ctx);
      if (pre.state !== "probe") return pre;
      if (body?.quick) return { model: pre.model, state: "unprobed", reason: "Resolves; not live-probed" };
      try {
        // First-token probe: cut the stream as soon as the model answers, so a
        // live verdict costs the prompt plus at most one output token.
        const ping = await pingModelFirstToken(pre.model);
        return classifyProbe(pre.model, ping);
      } catch (err) {
        return { model: pre.model, state: "error", reason: err?.message || String(err) };
      }
    }, CONCURRENCY);

    // One broken provider answers every model routed through it with the same
    // text. Judged per model that is N dead entries, and Remove dead would
    // delete a working combo; collapse it into one provider-level error first.
    return NextResponse.json({ results: collapseProviderFailures(results) });
  } catch (error) {
    console.log("Error probing combo models:", error);
    return NextResponse.json({ error: "Failed to probe combo models" }, { status: 500 });
  }
}
