import { getCombos } from "@/lib/localDb";
import { getKeyAccessContext, filterModelsListForKey } from "@/sse/services/keyAccess.js";
import { discoverCombosOnly } from "@/sse/services/modelDiscovery.js";
import { KEY_ACCESS_COMBO_OWNER } from "@/shared/constants/keyAccess.js";
import { PROVIDER_MODELS } from "@/shared/constants/models";

/**
 * Handle CORS preflight
 */
export async function OPTIONS() {
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "*"
    }
  });
}

/**
 * GET /v1beta/models - Gemini compatible models list
 * Returns models in Gemini API format
 */
export async function GET(request) {
  try {
    const access = await getKeyAccessContext(request, { discovery: true });
    if (access?.denied) return access.denied;
    const models = [];
    const seen = new Set();

    function addModel({ name, displayName, description, methods = ["generateContent"] }) {
      if (seen.has(name)) return;
      seen.add(name);
      models.push({
        name,
        displayName,
        description,
        supportedGenerationMethods: methods,
        inputTokenLimit: 128000,
        outputTokenLimit: 8192,
      });
    }

    const combos = (await getCombos())
      .filter(c => c.name && (!c.kind || c.kind === "llm"))
      .map(c => ({ id: c.name, owned_by: KEY_ACCESS_COMBO_OWNER }));
    for (const combo of await filterModelsListForKey(access, combos)) {
      addModel({
        name: "models/" + combo.id,
        displayName: combo.id,
        description: "Chat combo",
        methods: ["generateContent", "streamGenerateContent"],
      });
    }
    if (await discoverCombosOnly(access)) return Response.json({ models });

    const candidates = [];
    for (const [provider, providerModels] of Object.entries(PROVIDER_MODELS)) {
      for (const model of providerModels) {
        candidates.push({
          name: `models/${provider}/${model.id}`,
          displayName: model.name || model.id,
          description: `${provider} model: ${model.name || model.id}`,
        });

        if (provider === "gemini") {
          candidates.push({
            name: `models/${model.id}`,
            displayName: model.name || model.id,
            description: `Gemini model: ${model.name || model.id}`,
            methods: ["generateContent", "streamGenerateContent"],
          });
        }
      }
    }

    // Authorize each advertised spelling, including Google’s bare model IDs.
    const entries = candidates.map(model => ({ id: model.name.slice("models/".length), model }));
    for (const entry of await filterModelsListForKey(access, entries)) addModel(entry.model);

    return Response.json({ models });
  } catch (error) {
    console.log("Error fetching models:", error);
    return Response.json({ error: { message: error.message } }, { status: 500 });
  }
}
