import { describe, expect, it, vi } from "vitest";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";

const db = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getCombos: vi.fn(async () => []),
  getCustomModels: vi.fn(async () => []),
  getModelAliases: vi.fn(async () => ({})),
}));

vi.mock("@/lib/localDb", () => db);
vi.mock("@/lib/disabledModelsDb", () => ({
  getDisabledModels: vi.fn(async () => ({})),
}));

const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");

const connection = (providerSpecificData = {}) => [{ id: 1, provider: "antigravity", isActive: true, providerSpecificData }];
const agIds = async (kind) => (await buildModelsList([kind])).map((m) => m.id).filter((id) => id.startsWith("ag/"));

describe("Antigravity Nano Banana listing", () => {
  it.each([
    ["an active connection", connection()],
    ["explicitly enabled models", connection({ enabledModels: ["gemini-nano-banana-3", "gemini-3.1-flash-image", "gemini-3.8-flash"] })],
    ["no connections", []],
  ])("lists it for both images and chat with %s", async (_label, connections) => {
    db.getProviderConnections.mockResolvedValue(connections);

    expect((await agIds("image")).sort()).toEqual(["ag/gemini-3.1-flash-image", "ag/gemini-nano-banana-3"]);
    const chatIds = await agIds("llm");
    expect(chatIds).toContain("ag/gemini-nano-banana-3");
    expect(chatIds).not.toContain("ag/gemini-3.1-flash-image");
  });

  it("reports image output and keeps the other Gemini capabilities", async () => {
    db.getProviderConnections.mockResolvedValue(connection());

    for (const kind of ["image", "llm"]) {
      const entry = (await buildModelsList([kind])).find((m) => m.id === "ag/gemini-nano-banana-3");
      expect(entry.capabilities.imageOutput).toBe(true);
    }
    expect(getCapabilitiesForModel("antigravity", "gemini-nano-banana-3"))
      .toEqual({ ...getCapabilitiesForModel("antigravity", "gemini-unlisted"), imageOutput: true });
  });
});
