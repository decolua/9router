// Model id namespace restore at the routing layer.
//
// The "provider/model" routing form collides with upstream ids that carry the
// same first segment. NVIDIA NIM ids are themselves namespaced
// ("nvidia/nemotron-…"), so parseModel treats "nvidia" as a gateway alias and
// the bare remainder ("nemotron-…") reaches the upstream, which answers 404.
// The same shape exists for fal-ai ("fal-ai/flux/…") and poolside
// ("poolside/laguna-…"). When the full requested string is itself a registry
// catalog id of the resolved provider, it IS the upstream id and must be kept
// verbatim — through direct requests AND through user model aliases.
//
// NOT pinned: providers whose catalog ids never repeat the prefix (openai,
// openrouter nested namespaces) must keep the legacy stripped behavior.
import { describe, it, expect } from "vitest";

import {
  getModelInfoCore,
  keepFullCatalogModelId,
  parseModel,
} from "open-sse/services/model.js";
import { getModelMeta, getModelParams } from "open-sse/config/providerModels.js";

describe("namespaced upstream catalog ids survive routing", () => {
  it("keeps NVIDIA NIM catalog ids verbatim (chat + embedding shapes)", async () => {
    const info = await getModelInfoCore("nvidia/nemotron-3.5-lightning-30b-a3b", {});
    expect(info).toEqual({ provider: "nvidia", model: "nvidia/nemotron-3.5-lightning-30b-a3b" });

    const embed = await getModelInfoCore("nvidia/nemotron-3.5-embed-8b", {});
    expect(embed.model).toBe("nvidia/nemotron-3.5-embed-8b");
  });

  it("keeps fal-ai and poolside catalog ids verbatim (same collision shape)", async () => {
    expect(await getModelInfoCore("fal-ai/flux/schnell", {}))
      .toEqual({ provider: "fal-ai", model: "fal-ai/flux/schnell" });
    expect(await getModelInfoCore("poolside/laguna-xs-2.1", {}))
      .toEqual({ provider: "poolside", model: "poolside/laguna-xs-2.1" });
  });

  it("keeps user model aliases targeting namespaced catalog ids verbatim", async () => {
    const info = await getModelInfoCore("nem", { nem: "nvidia/nemotron-3.5-lightning-30b-a3b" });
    expect(info).toEqual({ provider: "nvidia", model: "nvidia/nemotron-3.5-lightning-30b-a3b" });
  });

  it("preserves legacy behavior for providers without the collision", async () => {
    // bare catalog ids on a colliding provider stay bare
    expect(await getModelInfoCore("nvidia/fastpitch", {}))
      .toEqual({ provider: "nvidia", model: "fastpitch" });
    // non-colliding providers keep the stripped routing form
    expect(await getModelInfoCore("openai/gpt-5.6", {}))
      .toEqual({ provider: "openai", model: "gpt-5.6" });
    // nested upstream namespaces (openrouter) keep everything after the gateway alias
    expect(await getModelInfoCore("openrouter/z-ai/glm-5.3-flash", {}))
      .toEqual({ provider: "openrouter", model: "z-ai/glm-5.3-flash" });
  });

  it("parseModel itself is unchanged — the restore is resolution-layer only", () => {
    expect(parseModel("nvidia/nemotron-3.5-lightning-30b-a3b"))
      .toMatchObject({ provider: "nvidia", model: "nemotron-3.5-lightning-30b-a3b", isAlias: false });
  });

  it("the full id is what makes declared embedding params (input_type) resolvable", () => {
    // registry declares input_type for the nemotron embedding models
    expect(getModelMeta("nvidia", "nvidia/nemotron-3.5-embed-8b")?.params).toContain("input_type");
    // the alias-stripped bare form misses the catalog (root cause of the upstream 400)
    expect(getModelMeta("nvidia", "nemotron-3.5-embed-8b")).toBeNull();
    expect(getModelParams("nvidia", "nvidia/nemotron-3.5-embed-8b")).toContain("input_type");
  });

  it("keepFullCatalogModelId is inert for non-catalog or slash-less strings", () => {
    expect(keepFullCatalogModelId("nvidia", "unknown/family", "unknown/family")).toBe("unknown/family");
    expect(keepFullCatalogModelId(null, "nvidia/nemotron-3.5-embed-8b", "nemotron-3.5-embed-8b"))
      .toBe("nemotron-3.5-embed-8b");
    expect(keepFullCatalogModelId("openai", "gpt-5.6", "gpt-5.6")).toBe("gpt-5.6");
  });
});
