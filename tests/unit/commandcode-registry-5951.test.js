import { describe, expect, it } from "vitest";

import commandcode from "../../open-sse/providers/registry/commandcode.js";
import { PROVIDER_MODELS } from "../../open-sse/config/providerModels.js";

// #5951: cmc/zai-org/GLM-5.4 is in Command Code's live catalog (enabled on the
// provider page, serves routed traffic) but was missing from the static
// registry seeds, so it never reached the /api/models aggregation
// (AI_MODELS is flattened from PROVIDER_MODELS) nor the Combo model selector.
describe("commandcode registry model seeds (#5951)", () => {
  it("includes zai-org/GLM-5.4 in the registry seeds", () => {
    const modelIds = commandcode.models.map((m) => m.id);
    expect(modelIds).toContain("zai-org/GLM-5.4");
  });

  it("exposes zai-org/GLM-5.4 through PROVIDER_MODELS (the /api/models source)", () => {
    const models = PROVIDER_MODELS.commandcode || [];
    expect(models.map((m) => m.id)).toContain("zai-org/GLM-5.4");
    const entry = models.find((m) => m.id === "zai-org/GLM-5.4");
    expect(entry?.name).toBeTruthy();
  });

  it("keeps the previously listed GLM siblings", () => {
    const modelIds = commandcode.models.map((m) => m.id);
    for (const id of ["zai-org/GLM-5.2", "zai-org/GLM-5.2-Fast", "zai-org/GLM-5.1", "zai-org/GLM-5"]) {
      expect(modelIds).toContain(id);
    }
  });
});
