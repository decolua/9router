import { describe, expect, it } from "vitest";
import REGISTRY from "../../open-sse/providers/registry/index.js";
import {
  getModelMeta,
  getModelParams,
  getModelType,
  getModelUpstreamId,
  isValidModel,
} from "../../open-sse/config/providerModels.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { parseModel } from "../../open-sse/services/model.js";

describe("self-prefixed NVIDIA registry model ids", () => {
  it("resolves every stripped official registry id back to its upstream id", () => {
    const nvidia = REGISTRY.find((entry) => entry.id === "nvidia");
    const selfPrefixed = nvidia.models.filter((model) => model.id.startsWith("nvidia/"));

    expect(selfPrefixed.length).toBeGreaterThan(0);
    for (const model of selfPrefixed) {
      const strippedId = model.id.slice("nvidia/".length);
      expect(getModelUpstreamId("nvidia", strippedId)).toBe(model.id);
    }
  });

  it("resolves the id clients receive from /v1/models after parseModel strips the alias", () => {
    const parsed = parseModel("nvidia/nemotron-3.5-bolt-e4b");

    expect(parsed).toMatchObject({ provider: "nvidia", model: "nemotron-3.5-bolt-e4b" });
    expect(getModelUpstreamId(parsed.provider, parsed.model)).toBe("nvidia/nemotron-3.5-bolt-e4b");
  });

  it("keeps the double-prefixed addressing used by existing configs working", () => {
    const parsed = parseModel("nvidia/nvidia/nemotron-3.5-bolt-e4b");

    expect(parsed).toMatchObject({ provider: "nvidia", model: "nvidia/nemotron-3.5-bolt-e4b" });
    expect(getModelUpstreamId(parsed.provider, parsed.model)).toBe("nvidia/nemotron-3.5-bolt-e4b");
  });

  it("resolves registry metadata for stripped self-prefixed ids", () => {
    expect(getModelMeta("nvidia", "nemotron-3.5-embed-8b")?.id).toBe("nvidia/nemotron-3.5-embed-8b");
    expect(getModelType("nvidia", "nemotron-3.5-embed-8b")).toBe("embedding");
    expect(getModelParams("nvidia", "nemotron-3.5-embed-8b")).toContain("input_type");
    expect(isValidModel("nvidia", "nemotron-3.5-embed-8b")).toBe(true);
  });

  it("leaves vendor-prefixed NVIDIA ids unchanged", () => {
    expect(getModelUpstreamId("nvidia", "meta/llama-3.3-70b-instruct")).toBe("meta/llama-3.3-70b-instruct");
    expect(getModelUpstreamId("nvidia", "qwen/qwen4-35b-a3b")).toBe("qwen/qwen4-35b-a3b");
    expect(getModelUpstreamId("nvidia", "minimaxai/minimax-m3")).toBe("minimaxai/minimax-m3");
  });

  it("restores the nvidia namespace for models not in the registry yet", () => {
    expect(getModelUpstreamId("nvidia", "nemotron-4-340b-instruct")).toBe("nvidia/nemotron-4-340b-instruct");
    expect(getModelUpstreamId("nvidia", "nemotron-4-340b-instruct(high)"))
      .toBe("nvidia/nemotron-4-340b-instruct(high)");
    expect(getModelUpstreamId("nvidia", "some-new-vendor/model")).toBe("some-new-vendor/model");
    expect(getModelUpstreamId("nvidia", "fastpitch")).toBe("fastpitch");
  });
});

describe("NVIDIA provider capabilities for stripped self-prefixed ids", () => {
  it("returns the same capabilities as the full self-prefixed id", () => {
    for (const strippedId of [
      "nemotron-3-ultra-550b-a55b",
      "nemotron-3.5-bolt-e4b",
      "nemotron-3.5-super-vl-120b-a12b",
    ]) {
      expect(getCapabilitiesForModel("nvidia", strippedId))
        .toEqual(getCapabilitiesForModel("nvidia", `nvidia/${strippedId}`));
    }

    expect(getCapabilitiesForModel("nvidia", "nemotron-3-ultra-550b-a55b"))
      .toMatchObject({ contextWindow: 1000000, tools: true, reasoning: true, maxOutput: 8192 });
    expect(getCapabilitiesForModel("nvidia", "nemotron-3.5-super-vl-120b-a12b"))
      .toMatchObject({ vision: true, reasoning: true, contextWindow: 1048576, maxOutput: 131072 });
  });
});

describe("other self-prefixed registries stay intact", () => {
  it("resolves poolside and fal-ai ids with or without the provider prefix", () => {
    expect(getModelUpstreamId("poolside", "laguna-xs-2.1")).toBe("poolside/laguna-xs-2.1");
    expect(getModelUpstreamId("poolside", "poolside/laguna-xs-2.1")).toBe("poolside/laguna-xs-2.1");
    expect(getCapabilitiesForModel("poolside", "laguna-xs-2.1"))
      .toEqual(getCapabilitiesForModel("poolside", "poolside/laguna-xs-2.1"));

    expect(getModelUpstreamId("fal-ai", "flux/schnell")).toBe("fal-ai/flux/schnell");
    expect(getModelUpstreamId("fal-ai", "fal-ai/flux/schnell")).toBe("fal-ai/flux/schnell");
    expect(getModelType("fal-ai", "flux/schnell")).toBe("image");
    expect(getModelParams("fal-ai", "flux/schnell")).toEqual(expect.arrayContaining(["n", "size"]));
  });
});
