import { beforeEach, describe, expect, it, vi } from "vitest";

const fsMock = vi.hoisted(() => ({
  store: null,
  readFile: vi.fn(async () => {
    if (fsMock.store === null) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    return fsMock.store;
  }),
  writeFile: vi.fn(async (_p, content) => { fsMock.store = content; }),
  mkdir: vi.fn(async () => {}),
  access: vi.fn(async () => {}),
}));

const dbMock = vi.hoisted(() => ({
  getCombos: vi.fn(async () => []),
  getModelAliases: vi.fn(async () => ({})),
}));

vi.mock("fs/promises", () => ({ default: fsMock, ...fsMock }));
vi.mock("../../src/app/api/cli-tools/resolveApiKey.js", () => ({
  resolveCliApiKey: vi.fn(async () => "test-key"),
}));
vi.mock("@/lib/localDb", () => dbMock);

const { POST } = await import("../../src/app/api/cli-tools/opencode-settings/route.js");
const post = (body) => POST({ json: async () => body });
const written = () => JSON.parse(fsMock.store).provider["9router"].models;

describe("opencode-settings POST model limits", () => {
  beforeEach(() => {
    fsMock.store = null;
    vi.clearAllMocks();
    dbMock.getCombos.mockResolvedValue([]);
    dbMock.getModelAliases.mockResolvedValue({});
  });

  it("writes Deploy context and output limits so OpenCode does not default to 200k", async () => {
    await post({
      baseUrl: "http://localhost:20128",
      models: ["deploy/deepseek-ai/deepseek-v4.1-flash-1214"],
    });
    expect(written()["deploy/deepseek-ai/deepseek-v4.1-flash-1214"].limit).toEqual({
      context: 1000000,
      output: 32768,
    });
  });

  it("resolves combo models through the same capabilities as /v1/models", async () => {
    dbMock.getCombos.mockResolvedValue([
      { name: "9Router-Deploy", models: ["deploy/deepseek-ai/deepseek-v4.1-flash-1214"] },
    ]);
    await post({ baseUrl: "http://localhost:20128", models: ["9Router-Deploy"] });
    expect(written()["9Router-Deploy"].limit).toEqual({ context: 1000000, output: 32768 });
  });

  it("resolves user aliases and preserves an existing limit when caps are unknown", async () => {
    dbMock.getModelAliases.mockResolvedValue({
      "my-deploy": "deploy/deepseek-ai/deepseek-v4.1-flash-1214",
    });
    fsMock.store = JSON.stringify({
      provider: {
        "9router": {
          npm: "@ai-sdk/openai-compatible",
          options: {},
          models: {
            "custom-unknown": { name: "x", limit: { context: 512000, output: 16000 } },
          },
        },
      },
    });
    await post({
      baseUrl: "http://localhost:20128",
      models: ["my-deploy", "custom-unknown"],
    });
    expect(written()["my-deploy"].limit).toEqual({ context: 1000000, output: 32768 });
    expect(written()["custom-unknown"].limit).toEqual({ context: 512000, output: 16000 });
  });
});
