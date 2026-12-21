import { NextResponse } from "next/server";
import { getProviderConnections, getCustomModels, getModelAliases, addCustomModel } from "@/models";
import { getProviderAlias, isOpenAICompatibleProvider, isAnthropicCompatibleProvider } from "@/shared/constants/providers";
import { getModelsByProviderId } from "open-sse/config/providerModels.js";
import { discoverConnectionModels } from "@/app/api/providers/[id]/models/route.js";

export const dynamic = "force-dynamic";

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), ms)),
  ]);
}

export async function POST(request) {
  try {
    const { searchParams } = new URL(request.url);
    const dryRun = searchParams.get("dryRun") === "true";

    const allConns = await getProviderConnections();
    // Pick first active connection per provider (sorted by priority in repo)
    const activeByProvider = new Map();
    for (const c of allConns) {
      if (c.isActive === false) continue;
      if (!activeByProvider.has(c.provider)) activeByProvider.set(c.provider, c);
    }

    const [customModels, modelAliases] = await Promise.all([
      getCustomModels(),
      getModelAliases(),
    ]);

    const results = [];
    const CONCURRENCY = 5;
    const queue = [...activeByProvider.entries()];

    // Each worker drains the shared queue until it is empty. The while loop is
    // what keeps the worker promise alive across iterations, so Promise.all
    // below cannot resolve while work is still queued and the summary cannot be
    // computed from a partially-filled results array.
    const worker = async () => {
      while (queue.length > 0) {
        const next = queue.shift();
        if (!next) return;
        const [provider, conn] = next;
        try {
          const result = await withTimeout(discoverConnectionModels(conn), 30000);
          if (result.error) {
            if (result.unsupported) {
              results.push({ provider, unsupported: true, error: result.error });
            } else {
              results.push({ provider, error: result.error, status: result.status });
            }
          } else {
            const isCompatible = isOpenAICompatibleProvider(provider) || isAnthropicCompatibleProvider(provider);
            const storageAlias = isCompatible ? provider : getProviderAlias(provider);
            const builtIn = getModelsByProviderId(provider).map((m) => m.id);
            const customForProvider = customModels
              .filter((e) => e.providerAlias === storageAlias)
              .map((e) => e.id);
            const aliasTails = Object.values(modelAliases)
              .filter((v) => String(v).startsWith(storageAlias + "/"))
              .map((v) => String(v).split("/").pop());
            const knownIds = new Set([...builtIn, ...customForProvider, ...aliasTails]);
            let imported = 0;
            let skipped = 0;
            for (const m of result.models || []) {
              const id = m.id || m.name;
              if (!id) continue;
              if (knownIds.has(id)) {
                skipped++;
                continue;
              }
              if (!dryRun) {
                await addCustomModel({
                  providerAlias: storageAlias,
                  id,
                  type: "llm",
                  name: m.name || id,
                });
              }
              knownIds.add(id);
              imported++;
            }
            results.push({
              provider,
              imported,
              skipped,
              ...(result.warning ? { warning: result.warning } : {}),
            });
          }
        } catch (e) {
          results.push({ provider, error: e.message });
        }
      }
    };

    const workers = Array.from(
      { length: Math.min(CONCURRENCY, queue.length) },
      () => worker(),
    );
    await Promise.all(workers);

    const imported = results.filter((r) => r.imported > 0).length;
    const totalImported = results.reduce((sum, r) => sum + (r.imported || 0), 0);
    const totalSkipped = results.reduce((sum, r) => sum + (r.skipped || 0), 0);
    const failed = results.filter((r) => r.error && !r.unsupported).length;
    const unsupported = results.filter((r) => r.unsupported).length;

    return NextResponse.json({
      success: true,
      dryRun,
      summary: {
        providersChecked: activeByProvider.size,
        imported,
        totalImported,
        totalSkipped,
        failed,
        unsupported,
      },
      results,
    });
  } catch (error) {
    console.log("Error in bulk import:", error);
    return NextResponse.json({ error: "Failed to import models" }, { status: 500 });
  }
}