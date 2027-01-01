import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { getCredentials, access, saveUsage } = vi.hoisted(() => ({
  getCredentials: vi.fn(), access: vi.fn(), saveUsage: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({ getSettings: async () => ({}) }));
vi.mock("@/lib/usageDb.js", () => ({ saveRequestUsage: saveUsage }));
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: getCredentials, markAccountUnavailable: vi.fn(), clearAccountError: vi.fn(),
  extractApiKey: vi.fn(), isValidApiKey: vi.fn(),
}));
vi.mock("@/sse/services/keyAccess.js", () => ({ getKeyAccessContext: vi.fn(), enforceKeyAccess: access }));
vi.mock("@/sse/services/model.js", () => ({
  getModelInfo: async () => ({ provider: "stability-ai", model: "stable-image-core" }),
  getComboModels: async () => null,
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({ checkAndRefreshToken: vi.fn(), updateProviderCredentials: vi.fn() }));
vi.mock("open-sse/services/combo.js", () => ({ handleComboChat: vi.fn() }));

import { handleImageGeneration } from "@/sse/handlers/imageGeneration.js";
import { handleImageGenerationCore } from "open-sse/handlers/imageGenerationCore.js";
import stability from "open-sse/providers/registry/stability-ai.js";

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ image: "unexpected" })));
});
afterEach(() => vi.unstubAllGlobals());

function request() {
  return new Request("http://localhost/v1/images/generations", {
    method: "POST", body: JSON.stringify({ model: "stability/stable-image-core", prompt: "sunset" }),
  });
}

it("reports the retired service before looking up or rotating accounts", async () => {
  const response = await handleImageGeneration(request());
  expect(response.status).toBe(410);
  expect((await response.json()).error.message).toMatch(/Stability AI.*retired/i);
  expect(getCredentials).not.toHaveBeenCalled();
  expect(saveUsage).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it("retains the access check ahead of the retirement notice", async () => {
  access.mockResolvedValueOnce(new Response(null, { status: 403 }));
  expect((await handleImageGeneration(request())).status).toBe(403);
  expect(getCredentials).not.toHaveBeenCalled();
});

it.each(stability.models.map(m => m.id))("keeps %s off the retired API even for direct core callers", async model => {
  const result = await handleImageGenerationCore({
    body: { prompt: "sunset" }, modelInfo: { provider: stability.id, model },
    credentials: { apiKey: "fixture" }, onUsage: saveUsage,
  });
  expect(result.status).toBe(410);
  expect(result.success).toBe(false);
  expect(saveUsage).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});
