import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/models/route.js";
import { getDisabledModels } from "@/lib/disabledModelsDb";
import { buildModelGroups } from "@/shared/utils/selectableModels.js";

vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: vi.fn() }));
vi.mock("@/models", () => ({
  getModelAliases: async () => ({}),
  getCustomModels: async () => [
    { providerAlias: "ocg", id: "claude-haiku-5-5" },
    { providerAlias: "ocg", id: "extra" },
    { providerAlias: "opencode-go", id: "full-id" },
    { providerAlias: "other", id: "extra" },
  ],
}));

const provider = "opencode-go";
const alias = "ocg";
const registered = "claude-haiku-5-5";
const groups = (disabledModels) => buildModelGroups({
  connections: [{ provider, isActive: true }], disabledModels,
});
async function catalog(disabled) {
  getDisabledModels.mockResolvedValueOnce(disabled);
  const response = await GET();
  expect(response.status).toBe(200);
  return (await response.json()).models.map((row) => row.fullModel);
}

describe("disabled models in the dashboard catalog and picker", () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([provider, alias])("hides the entire group for a wildcard under %s", async (key) => {
    const disabled = { [key]: ["*"] };
    expect(groups(disabled)[provider]).toBeUndefined();
    const ids = await catalog(disabled);
    expect(ids.some((id) => id.startsWith(provider + "/") || id.startsWith(alias + "/"))).toBe(false);
    expect(ids).toContain("other/extra");
  });

  it("combines ID and alias exclusions without reviving a hidden model via a custom row", async () => {
    const ids = await catalog({ [provider]: [registered, "extra"], [alias]: ["full-id"] });
    expect(ids).not.toContain(provider + "/" + registered);
    expect(ids).not.toContain(alias + "/" + registered);
    expect(ids).not.toContain(alias + "/extra");
    expect(ids).not.toContain(provider + "/full-id");
    expect(ids).toContain("other/extra");
  });

  it("keeps other models selectable and restores the group when enabled", async () => {
    const all = groups({})[provider].models;
    expect(all.length).toBeGreaterThan(1);
    expect(groups({ [alias]: [all[0].id] })[provider].models).toEqual(all.slice(1));
    expect(await catalog({})).toContain(alias + "/extra");
  });
});
