import { describe, expect, it } from "vitest";

import { getModelsByProviderId, getModelUpstreamId } from "../../open-sse/config/providerModels.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { getPricingForModel } from "../../open-sse/providers/pricing.js";

// Ids returned by Cloud Code fetchAvailableModels that the static registry did not already have.
const CATALOG_IDS = [
  "gemini-4-hydrogen-tiered-xhigh",
  "gemini-4-hydrogen-tiered-high",
  "gemini-4-hydrogen-sonar",
  "gemini-3.8-flash-tiered",
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-3-flash",
  "gemini-2.5-flash",
  "gemini-2.5-flash-lite",
  "gemini-2.5-flash-thinking",
  "gemini-nano-banana-3",
];

describe("antigravity live catalog models", () => {
  it("registers each catalog id and sends that id upstream", () => {
    const ids = getModelsByProviderId("antigravity").map((model) => model.id);
    for (const id of CATALOG_IDS) {
      expect(ids).toContain(id);
      expect(getModelUpstreamId("ag", id, {})).toBe(id);
    }
  });

  it("prices the tiered 3.8 flash id with the 3.8 flash rate", () => {
    expect(getPricingForModel("antigravity", "gemini-3.8-flash-tiered")).toEqual(
      getPricingForModel("antigravity", "gemini-3.8-flash")
    );
  });

  it("treats nano banana 3 as an image model", () => {
    expect(getCapabilitiesForModel("antigravity", "gemini-nano-banana-3")).toMatchObject({
      imageOutput: true,
    });
  });
});
