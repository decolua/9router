import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: vi.fn(),
}));

import { proxyAwareFetch } from "../../open-sse/utils/proxyFetch.js";
import {
  clearCopilotModelCache,
  resolveCopilotModels,
} from "../../open-sse/services/copilotModels.js";
import { mergeCatalogModels } from "../../src/shared/utils/selectableModels.js";

const credentials = { accessToken: "access", providerSpecificData: { copilotToken: "copilot" } };
const response = (data) => new Response(JSON.stringify({ data }), {
  status: 200,
  headers: { "content-type": "application/json" },
});
const model = (id) => ({ id, name: id, capabilities: { type: "chat" }, policy: { state: "enabled" } });

describe("Copilot Fusion live catalog", () => {
  beforeEach(() => {
    clearCopilotModelCache();
    proxyAwareFetch.mockReset();
  });

  it("adds fusion to a non-empty live catalog once", async () => {
    proxyAwareFetch.mockResolvedValue(response([model("gpt-4o"), model("fusion")]));
    const result = await resolveCopilotModels(credentials);
    const ids = result.models.map((m) => m.id);
    expect(ids).toContain("gpt-4o");
    expect(ids.filter((id) => id === "fusion")).toHaveLength(1);
  });

  it("does not treat an empty live catalog as a catalog containing only fusion", async () => {
    proxyAwareFetch.mockResolvedValue(response([]));
    await expect(resolveCopilotModels(credentials)).resolves.toBeNull();
  });

  it("merges the virtual fusion model into an older cached GitHub catalog", () => {
    const merged = mergeCatalogModels("github", [{ id: "gpt-6-luna", name: "GPT-6 Luna" }]);
    expect(merged.map((model) => model.id)).toContain("fusion");
    expect(merged.find((model) => model.id === "fusion")).toMatchObject({
      name: "Copilot Fusion",
      virtual: true,
    });
    expect(merged.map((model) => model.id)).toContain("gpt-6-luna");
  });
});
