import { NextResponse } from "next/server";
import { buildModelsList } from "@/app/api/v1/models/route.js";
import { listModelShow } from "@/lib/db/repos/modelShowRepo.js";

export const dynamic = "force-dynamic";

const ALL_KINDS = ["llm", "embedding", "image", "tts", "stt", "imageToText", "video"];

function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), ms))]);
}

// GET /api/model-show/candidates — everything routable on this hub (providers,
// media providers, combos) so the dashboard can pick what to publish.
export async function GET() {
  try {
    let list;
    try {
      list = await withTimeout(buildModelsList(ALL_KINDS), 12000);
    } catch {
      list = await buildModelsList(ALL_KINDS, { skipDynamicFetch: true });
    }
    const selected = new Set((await listModelShow()).map((m) => m.modelId));
    const candidates = list.map((m) => {
      const isCombo = m.owned_by === "combo";
      const category = isCombo ? "combo" : (m.kind || "llm");
      return {
        modelId: m.id,
        displayName: m.name || m.id,
        sourceType: isCombo ? "combo" : category === "llm" ? "provider" : "media-provider",
        category,
        providerAlias: isCombo ? null : m.owned_by || null,
        selected: selected.has(m.id),
      };
    });
    return NextResponse.json({ candidates });
  } catch (e) {
    return NextResponse.json({ error: e.message }, { status: 500 });
  }
}
