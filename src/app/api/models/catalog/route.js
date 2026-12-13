import { NextResponse } from "next/server";
import { getSettings, updateSettings, getProviderNodes } from "@/lib/db/index.js";
import { buildModelsList } from "@/app/api/v1/models/route.js";
import { AI_PROVIDERS } from "@/shared/constants/providers";
import {
  lookupModelLimitOverride,
  normalizeAdvertisedModelsConfig,
  validateAdvertisedModelsInput,
} from "@/shared/utils/advertisedModels";

export const dynamic = "force-dynamic";
export const revalidate = 0;

const ALL_CATALOG_KINDS = [
  "llm",
  "image",
  "embedding",
  "tts",
  "stt",
  "imageToText",
  "webSearch",
  "webFetch",
];

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
};

/**
 * GET /api/models/catalog
 * Returns the full candidate catalog (unfiltered by advertisedModels) alongside
 * the persisted advertisedModels configuration, provider metadata, and stale IDs.
 */
export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const skipDynamicFetch = searchParams.get("skipDynamicFetch") === "1";

    const [settings, providerNodes, rawModels] = await Promise.all([
      getSettings(),
      getProviderNodes().catch(() => []),
      buildModelsList(ALL_CATALOG_KINDS, {
        skipDynamicFetch,
        bypassAdvertisedFilter: true,
        includeMeta: true,
      }),
    ]);

    const config = normalizeAdvertisedModelsConfig(settings?.advertisedModels);
    const allowSet = new Set(config.models.map((id) => id.toLowerCase()));
    const nodeById = new Map((providerNodes || []).map((n) => [n.id, n]));

    const providersMap = new Map();
    const availableIdSet = new Set();

    const models = rawModels.map((entry) => {
      const { _meta, ...publicEntry } = entry;
      const meta = _meta || {};
      const providerId = meta.providerId || publicEntry.owned_by || "unknown";
      const isCombo = Boolean(meta.isCombo || publicEntry.owned_by === "combo");
      const isFreeNoAuth = Boolean(meta.isFreeNoAuth);
      const kind = meta.kind || publicEntry.kind || "llm";
      const node = nodeById.get(providerId);
      const providerInfo = AI_PROVIDERS[providerId];
      const providerName = isCombo
        ? "Combos"
        : (node?.name || providerInfo?.name || publicEntry.owned_by || providerId);

      availableIdSet.add(publicEntry.id.toLowerCase());

      if (!providersMap.has(providerId)) {
        providersMap.set(providerId, {
          id: providerId,
          name: providerName,
          alias: publicEntry.owned_by || providerId,
          isCombo,
          isFreeNoAuth,
          isCompatible: Boolean(meta.isCompatible),
        });
      }

      const override = lookupModelLimitOverride(config.overrides, publicEntry.id);

      return {
        ...publicEntry,
        name: meta.name || publicEntry.id,
        kind,
        providerId,
        providerName,
        isCombo,
        isFreeNoAuth,
        default_context_length: meta.defaultContextLength ?? null,
        default_max_completion_tokens: meta.defaultMaxCompletionTokens ?? null,
        override: override || null,
        hasOverride: Boolean(override),
        advertised:
          config.mode !== "allowlist" || allowSet.has(publicEntry.id.toLowerCase()),
      };
    });

    const staleIds = config.models.filter((id) => !availableIdSet.has(id.toLowerCase()));

    const llmModels = models.filter((m) => m.kind === "llm");
    const summary = {
      total: models.length,
      advertised: models.filter((m) => m.advertised).length,
      llmTotal: llmModels.length,
      llmAdvertised: llmModels.filter((m) => m.advertised).length,
    };

    return NextResponse.json(
      {
        config,
        models,
        providers: Array.from(providersMap.values()),
        staleIds,
        summary,
      },
      { headers: NO_STORE_HEADERS },
    );
  } catch (error) {
    console.log("Error fetching model catalog:", error);
    return NextResponse.json(
      { error: "Failed to fetch model catalog" },
      { status: 500, headers: NO_STORE_HEADERS },
    );
  }
}

/**
 * PUT /api/models/catalog
 * Updates the global advertisedModels configuration ({ mode, models }).
 */
export async function PUT(request) {
  try {
    let body;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }

    const payload = { ...body };
    if (payload.overrides === undefined) {
      const currentSettings = await getSettings();
      payload.overrides = normalizeAdvertisedModelsConfig(currentSettings?.advertisedModels).overrides;
    }

    const checked = validateAdvertisedModelsInput(payload);
    if (!checked.ok) {
      return NextResponse.json({ error: checked.error }, { status: 400 });
    }

    await updateSettings({ advertisedModels: checked.value });

    return NextResponse.json(
      { success: true, config: checked.value },
      { headers: NO_STORE_HEADERS },
    );
  } catch (error) {
    console.log("Error updating model catalog:", error);
    return NextResponse.json(
      { error: "Failed to update model catalog" },
      { status: 500, headers: NO_STORE_HEADERS },
    );
  }
}
