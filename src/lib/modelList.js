import { getModelAliases, getCustomModels } from "@/models";
import { getDisabledModels } from "@/lib/disabledModelsDb";
import { AI_MODELS } from "@/shared/constants/config";
import { getProviderAlias, ALIAS_TO_ID } from "@/shared/constants/providers";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { getThinkingLevels } from "open-sse/providers/thinkingLevels.js";

// Build the model list with alises and capability caps.
//
// Shared by GET /api/models (which ships the whole list) and POST
// /api/models/caps (which resolves a handful of ids for the combos page).
// Keeping one builder guarantees the two cannot drift: caps are computed with
// the PROVIDER_MODELS storage key (`m.provider`), NOT the resolved provider id,
// so re-deriving it elsewhere silently disagrees for the ~30 providers whose
// alias differs from their id (kr->kiro, cbcn->codebuddy-cn, gh->github, ...).
export async function buildModelList() {
  const modelAliases = await getModelAliases();
  const disabled = await getDisabledModels();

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
      return {
        ...m,
        fullModel,
        routedModel,
        alias: modelAliases[fullModel] || m.model,
        // Same per-model set /v1/models already publishes, so CLI-tool cards can
        // seed thinking levels instead of guessing them (Pi, opencode).
        ...(Array.isArray(thinkingLevels) && thinkingLevels.length > 0 ? { thinking_levels: thinkingLevels } : {}),
        caps: {
          vision: c.vision,
          search: c.search,
          reasoning: c.reasoning,
          contextWindow: c.contextWindow,
          maxOutput: c.maxOutput,
        },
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
  const customModels = (await getCustomModels()).filter((m) => {
    if (!m?.id || (m.kind || m.type || "llm") !== "llm") return false;
    if (seenRouted.has(`${m.providerAlias}/${m.id}`)) return false;
    return !seenFull.has(`${m.providerAlias}/${m.id}`);
  });
  for (const m of customModels) {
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
      alias: modelAliases[fullModel] || m.id,
      ...(Array.isArray(thinkingLevels) && thinkingLevels.length > 0 ? { thinking_levels: thinkingLevels } : {}),
      caps: {
        vision: c.vision,
        search: c.search,
        reasoning: c.reasoning,
        contextWindow: c.contextWindow,
        maxOutput: c.maxOutput,
        ...(m.caps || {}),
      },
    });
  }

  return models;
}
