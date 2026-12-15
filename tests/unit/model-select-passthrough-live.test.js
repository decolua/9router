import fs from "fs";
import { describe, it, expect } from "vitest";
import { buildModelGroups, LIVE_CATALOG_PROVIDERS, ALL_PROVIDERS } from "@/shared/utils/selectableModels.js";
import { AI_PROVIDERS, getProviderAlias } from "@/shared/constants/providers.js";
import { getModelsByProviderId, getModelKind } from "@/shared/constants/models.js";

const connectionFor = (provider, id = `conn-${provider}`) => ({
  id,
  provider,
  isActive: true,
});

describe("passthrough providers use their live catalog", () => {
  const livePassthroughProviders = LIVE_CATALOG_PROVIDERS.filter(
    (providerId) => AI_PROVIDERS[providerId]?.passthroughModels
  );

  it.each(livePassthroughProviders)(
    "surfaces live models for passthrough provider %s",
    (providerId) => {
      const connection = connectionFor(providerId);
      const groups = buildModelGroups({
        connections: [connection],
        allConnections: [connection],
        liveModels: { [providerId]: [{ id: "live-model", name: "Live Model" }] },
      });

      expect(groups[providerId]?.models).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: "live-model",
            name: "Live Model",
            value: `${getProviderAlias(providerId)}/live-model`,
          }),
        ])
      );
    },
  );

  it("works for any passthrough provider, including ones not in the registry", () => {
    const providerId = "generic-passthrough";
    const connection = connectionFor(providerId);
    const groups = buildModelGroups({
      connections: [connection],
      allConnections: [connection],
      providers: {
        ...ALL_PROVIDERS,
        [providerId]: {
          name: "Generic Pass",
          alias: providerId,
          color: "#123456",
          passthroughModels: true,
        },
      },
      liveModels: {
        [providerId]: [
          { id: "live-a", name: "Live A", isVL: true, isReasoning: true, contextLength: 128000 },
        ],
      },
    });

    expect(groups[providerId]?.models).toEqual([
      {
        id: "live-a",
        name: "Live A",
        value: `${providerId}/live-a`,
        kind: null,
        caps: { vision: true, reasoning: true, contextWindow: 128000, maxOutput: undefined },
      },
    ]);
  });

  it("uses live rows for typed passthrough views as well", () => {
    const providerId = "generic-typed";
    const connection = connectionFor(providerId);
    const groups = buildModelGroups({
      connections: [connection],
      allConnections: [connection],
      kindFilter: "image",
      providers: {
        ...ALL_PROVIDERS,
        [providerId]: {
          name: "Generic Typed",
          alias: providerId,
          color: "#123456",
          passthroughModels: true,
          serviceKinds: ["image"],
        },
      },
      liveModels: {
        [providerId]: [
          { id: "live-image", name: "Live Image", type: "image", isVL: true, contextLength: 4096 },
        ],
      },
    });

    expect(groups[providerId]?.models).toEqual([
      {
        id: "live-image",
        name: "Live Image",
        value: `${providerId}/live-image`,
        kind: "image",
        caps: { vision: true, reasoning: false, contextWindow: 4096, maxOutput: undefined },
      },
    ]);
  });

  it("falls back to the static registry when the live list is empty", () => {
    const providerId = "minimax";
    const connection = connectionFor(providerId);
    const expected = getModelsByProviderId(providerId).find(
      (model) => !getModelKind(model) || getModelKind(model) === "llm"
    );
    const groups = buildModelGroups({
      connections: [connection],
      allConnections: [connection],
      liveModels: { [providerId]: [] },
    });

    expect(groups[providerId]?.models.map((model) => model.id)).toContain(expected.id);
  });
});

// ModelSelectModal.js is JSX, so guard that the Combo picker delegates to the
// shared resolver instead of keeping a hand-synced copy that can drift.
describe("ModelSelectModal delegates model grouping to the shared resolver", () => {
  const modalSrc = fs.readFileSync(
    new URL("../../src/shared/components/ModelSelectModal.js", import.meta.url),
    "utf-8"
  );

  it("calls buildModelGroups with the live provider catalogs", () => {
    expect(modalSrc).toContain("buildModelGroups({");
    expect(modalSrc).toContain("liveModels: liveModelsByProvider");
  });

  it("does not keep a separate passthrough branch", () => {
    expect(modalSrc).not.toContain("if (providerInfo.passthroughModels)");
  });
});
