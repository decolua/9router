import { describe, it, expect } from "vitest";
import { PROVIDER_MODELS } from "open-sse/providers/index.js";
import { getModelUpstreamId } from "open-sse/config/providerModels.js";

describe("Antigravity Gemini 3.8 Flash Tiered Support", () => {
  it("registers gemini-3.8-flash models in PROVIDER_MODELS.ag", () => {
    const models = PROVIDER_MODELS.ag;
    expect(models).toBeDefined();

    const high = models.find((m) => m.id === "gemini-3.8-flash-high");
    expect(high).toBeDefined();
    expect(high.upstreamModelId).toBe("gemini-3.8-flash-high(high)");

    const med = models.find((m) => m.id === "gemini-3.8-flash-medium");
    expect(med).toBeDefined();
    expect(med.upstreamModelId).toBe("gemini-3.8-flash-medium(medium)");

    const low = models.find((m) => m.id === "gemini-3.8-flash-low");
    expect(low).toBeDefined();
    expect(low.upstreamModelId).toBe("gemini-3.8-flash-low(low)");
  });

  it("resolves registered gemini-3.8-flash models to tiered upstream ids", () => {
    expect(getModelUpstreamId("ag", "gemini-3.8-flash-high")).toBe("gemini-3.8-flash-high(high)");
    expect(getModelUpstreamId("antigravity", "gemini-3.8-flash-high")).toBe("gemini-3.8-flash-high(high)");
    expect(getModelUpstreamId("ag", "gemini-3.8-flash-medium")).toBe("gemini-3.8-flash-medium(medium)");
    expect(getModelUpstreamId("ag", "gemini-3.8-flash-low")).toBe("gemini-3.8-flash-low(low)");
  });

  it("dynamically resolves unregistered flash tier models without 404", () => {
    expect(getModelUpstreamId("ag", "gemini-3.9-flash-high")).toBe("gemini-3.9-flash-high(high)");
    expect(getModelUpstreamId("antigravity", "gemini-4.0-flash-low")).toBe("gemini-4.0-flash-low(low)");
  });
});
