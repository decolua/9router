import { NextResponse } from "next/server";
import { buildModelList } from "@/lib/modelList";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { ALIAS_TO_ID } from "@/shared/constants/providers";

export const dynamic = "force-dynamic";

// Cap the request so a runaway caller cannot ask the server to resolve an
// unbounded number of models. A combos page references at most a few hundred.
const MAX_IDS = 2000;

// POST /api/models/caps - Resolve capabilities for a caller-supplied set of ids.
//
// The synced models.dev catalog is installed server-side only (instrumentation.js
// -> setCatalogSource), so the browser cannot resolve catalog-only limits and
// would report the generic context-window floor. Resolve here instead, using the
// exact same builder that backs GET /api/models so the two never disagree.
export async function POST(request) {
  try {
    const body = await request.json();
    const ids = Array.isArray(body?.ids) ? body.ids : [];
    if (ids.length > MAX_IDS) {
      return NextResponse.json({ error: `Too many ids (max ${MAX_IDS})` }, { status: 400 });
    }

    const models = await buildModelList();

    // Mirror the client map useModelCaps built: fullModel / routedModel are
    // qualified keys; `model` is the bare-id fallback. Last write wins, matching
    // the client's original assignment order.
    const byFull = new Map();
    const byId = new Map();
    for (const m of models) {
      if (!m.caps) continue;
      for (const key of [m.fullModel, m.routedModel, m.prefixedModel]) {
        if (key) byFull.set(key, m.caps);
      }
      if (m.model) byId.set(m.model, m.caps);
    }

    // Null-prototype maps: ids are caller-supplied, and a key like "__proto__"
    // must not reach the Object.prototype setter instead of becoming a plain entry.
    const caps = Object.create(null);
    const limits = Object.create(null);
    for (const id of ids) {
      if (typeof id !== "string" || !id) continue;

      // Qualified "provider/model" takes the exact row; a bare id falls back to
      // the bare-id map, exactly like the client resolveCaps did.
      let hit = byFull.get(id) || (id.includes("/") ? null : byId.get(id));
      if (!hit) {
        // Unlisted id (a hand-typed combo member, passthrough model): resolve
        // from the capability tables, mapping the UI alias to its provider id.
        const slash = id.indexOf("/");
        const alias = slash === -1 ? null : id.slice(0, slash);
        const model = slash === -1 ? id : id.slice(slash + 1);
        const provider = alias ? (ALIAS_TO_ID[alias] || alias) : null;
        const c = getCapabilitiesForModel(provider, model);
        hit = {
          vision: c.vision,
          search: c.search,
          reasoning: c.reasoning,
          contextWindow: c.contextWindow,
          maxOutput: c.maxOutput,
        };
      }

      caps[id] = {
        vision: hit.vision,
        search: hit.search,
        reasoning: hit.reasoning,
        contextWindow: hit.contextWindow,
        maxOutput: hit.maxOutput,
      };
      limits[id] = { contextWindow: hit.contextWindow, maxOutput: hit.maxOutput };
    }

    return NextResponse.json({ caps, limits });
  } catch (error) {
    console.log("Error resolving model caps:", error);
    return NextResponse.json({ error: "Failed to resolve model caps" }, { status: 500 });
  }
}
