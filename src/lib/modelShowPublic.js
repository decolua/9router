import { listModelShow } from "@/lib/db/repos/modelShowRepo.js";

// OpenAI-compatible entry for a curated model_show row.
export function toOpenAiEntry(e) {
  const created = Math.floor((Date.parse(e.createdAt) || Date.now()) / 1000);
  return {
    id: e.modelId,
    object: "model",
    created,
    owned_by: e.category === "combo" ? "combo" : (e.providerAlias || "agentopia"),
    name: e.displayName,
    kind: e.category,
  };
}

// Active curated entries as OpenAI entries, or null when none / DB unavailable.
// Never throws: callers fall back to the full catalog (graceful degradation).
export async function loadCuratedOpenAiModels() {
  try {
    const rows = await listModelShow({ activeOnly: true });
    if (!rows.length) return null;
    return rows.map(toOpenAiEntry);
  } catch (e) {
    console.log("[model_show] unavailable, falling back to full catalog:", e?.message || e);
    return null;
  }
}
