import { NextResponse } from "next/server";
import { getModelAliases, setModelAlias, getCustomModels, getProviderNodes } from "@/models";
import { getDisabledModels } from "@/lib/disabledModelsDb";
import { AI_MODELS } from "@/shared/constants/config";
import { getProviderAlias, ALIAS_TO_ID, isOpenAICompatibleProvider, isAnthropicCompatibleProvider } from "@/shared/constants/providers";
import { getCapabilitiesForModel, getKnownLimitsForModel } from "open-sse/providers/capabilities.js";
import { getThinkingLevels } from "open-sse/providers/thinkingLevels.js";
import { applyModelLimitsToCaps } from "@/shared/utils/modelTokenLimits";

// Models of a user-defined provider are stored under its node id but used under
// its prefix (combo seats, CLI tools), so callers need both spellings.
async function getNodePrefixes(customModels) {
  const isNode = (m) => isOpenAICompatibleProvider(m.providerAlias) || isAnthropicCompatibleProvider(m.providerAlias);
  if (!customModels.some((m) => m.providerAlias && isNode(m))) return new Map();
  const nodes = await getProviderNodes();
  return new Map(nodes.filter((n) => n?.prefix).map((n) => [n.id, n.prefix]));
}

// GET /api/models - Get models with aliases
export async function GET() {
  try {
    const modelAliases = await getModelAliases();
    const disabled = await getDisabledModels();
    const allCustomModels = await getCustomModels();
    const customByFullModel = new Map(
      allCustomModels
        .filter((m) => m?.providerAlias && m?.id && (m.kind || m.type || "llm") === "llm")
        .map((m) => [`${m.providerAlias}/${m.id}`, m]),
    );

    const models = AI_MODELS
      .filter((m) => {
        const alias = getProviderAlias(m.provider) || m.provider;
        const list = disabled[alias] || disabled[m.provider] || [];
        return !list.includes(m.model);
      })
      .map((m) => {
        const fullModel = `${m.provider}/${m.model}`;
        const providerAlias = getProviderAlias(m.provider) || m.provider;
        const routedModel = `${providerAlias}/${m.model}`;
        const c = getCapabilitiesForModel(m.provider, m.model);
        const thinkingLevels = getThinkingLevels(m.provider, m.model);
        const custom = customByFullModel.get(fullModel) || customByFullModel.get(routedModel);
        return {
          ...m,
          fullModel,
          routedModel,
          alias: modelAliases[fullModel] || m.model,
          // Same per-model set /v1/models already publishes, so CLI-tool cards can
          // seed thinking levels instead of guessing them (Pi, opencode).
          ...(Array.isArray(thinkingLevels) && thinkingLevels.length > 0 ? { thinking_levels: thinkingLevels } : {}),
          caps: applyModelLimitsToCaps({
            vision: c.vision,
            search: c.search,
            reasoning: c.reasoning,
            contextWindow: c.contextWindow,
            maxOutput: c.maxOutput,
          }, custom),
          limits: applyModelLimitsToCaps(getKnownLimitsForModel(m.provider, m.model), custom),
        };
      });

    // Custom models ride along; their stored caps override the name heuristic.
    // A custom row whose provider alias routes to an already-listed model is a
    // pure shadow: the real entry wins (and is listed first), but this row would
    // land later with the same routedModel key and the client's last-write-wins
    // map then serves its thinner caps (a pre-registry "add custom model" row
    // stores {vision, reasoning} only — no contextWindow). Drop the shadow and
    // resolve the survivors' provider id, not the UI alias: the capability
    // tables are keyed by provider id, and an alias like `ocg` misses the
    // provider-scoped entries and falls back to the generic patterns.
    const seenFull = new Set(models.map((m) => m.fullModel));
    const seenRouted = new Set(models.map((m) => m.routedModel));
    const customModels = allCustomModels.filter((m) => {
      if (!m?.id || (m.kind || m.type || "llm") !== "llm") return false;
      if (seenRouted.has(`${m.providerAlias}/${m.id}`)) return false;
      return !seenFull.has(`${m.providerAlias}/${m.id}`);
    });
    const nodePrefixes = await getNodePrefixes(customModels);
    for (const m of customModels) {
      const prefix = nodePrefixes.get(m.providerAlias);
      const fullModel = `${m.providerAlias}/${m.id}`;
      const providerId = ALIAS_TO_ID[m.providerAlias] || m.providerAlias;
      const c = getCapabilitiesForModel(providerId, m.id);
      const thinkingLevels = getThinkingLevels(providerId, m.id);
      models.push({
        provider: m.providerAlias,
        model: m.id,
        name: m.name || m.id,
        fullModel,
        routedModel: fullModel,
        ...(prefix ? { prefixedModel: `${prefix}/${m.id}` } : {}),
        alias: modelAliases[fullModel] || m.id,
        ...(Array.isArray(thinkingLevels) && thinkingLevels.length > 0 ? { thinking_levels: thinkingLevels } : {}),
        caps: applyModelLimitsToCaps({
          vision: c.vision,
          search: c.search,
          reasoning: c.reasoning,
          contextWindow: c.contextWindow,
          maxOutput: c.maxOutput,
          ...(m.caps || {}),
        }, m),
        limits: applyModelLimitsToCaps(getKnownLimitsForModel(providerId, m.id), m),
      });
    }

    return NextResponse.json({ models });
  } catch (error) {
    console.log("Error fetching models:", error);
    return NextResponse.json({ error: "Failed to fetch models" }, { status: 500 });
  }
}

// PUT /api/models - Update model alias
export async function PUT(request) {
  try {
    const body = await request.json();
    const { model, alias } = body;

    if (!model || !alias) {
      return NextResponse.json({ error: "Model and alias required" }, { status: 400 });
    }

    const modelAliases = await getModelAliases();

    // Check if alias already exists for different model
    const existingModel = Object.entries(modelAliases).find(
      ([key, val]) => val === alias && key !== model
    );

    if (existingModel) {
      return NextResponse.json({ error: "Alias already in use" }, { status: 400 });
    }

    // Update alias
    await setModelAlias(model, alias);

    return NextResponse.json({ success: true, model, alias });
  } catch (error) {
    console.log("Error updating alias:", error);
    return NextResponse.json({ error: "Failed to update alias" }, { status: 500 });
  }
}
