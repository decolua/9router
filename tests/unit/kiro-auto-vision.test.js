import { describe, it, expect } from "vitest";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { augmentModelsWithCapacityAdapter } from "../../open-sse/services/capacityAdapter.js";

describe("Kiro auto vision capabilities", () => {
  const settings = {
    capacityAdapter: {
      vision: { enabled: true, models: ["oc/mimo-v2.6-flash-free"] },
    },
  };

  it("marks kiro/auto as vision-capable", () => {
    expect(getCapabilitiesForModel("kiro", "auto").vision).toBe(true);
  });

  it.each([
    "kr/auto",
    "kiro/auto",
    "kr/auto@11111111-1111-4111-8111-111111111111",
  ])("does not prepend a fallback model for %s when vision is required", (model) => {
    const required = new Set(["vision"]);
    expect(augmentModelsWithCapacityAdapter([model], required, settings)).toEqual([model]);
  });

  it("still prepends a fallback for a non-vision kiro model", () => {
    const required = new Set(["vision"]);
    const augmented = augmentModelsWithCapacityAdapter(["kr/text-only-model"], required, settings);
    expect(augmented[0]).toBe("oc/mimo-v2.6-flash-free");
    expect(augmented).toContain("kr/text-only-model");
  });
});
