import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const connection = {
  id: "tokenrouter-connection",
  provider: "tokenrouter",
  authType: "apikey",
  apiKey: "test-key",
  isActive: true,
};

const mocks = vi.hoisted(() => ({
  createProviderNode: vi.fn(),
  getProviderNodeById: vi.fn(),
  updateProviderNode: vi.fn(),
  updateProviderConnection: vi.fn(),
  readProviderCatalogs: vi.fn(),
  saveProviderCatalog: vi.fn(),
}));

vi.mock("@/models", () => ({
  ...mocks,
  getProviderConnections: async () => [],
}));
vi.mock("@/lib/localDb", () => ({
  getProviderConnectionById: async () => connection,
  updateProviderConnection: mocks.updateProviderConnection,
  getProviderConnections: async () => [connection],
  getCombos: async () => [],
  getCustomModels: async () => [],
  getModelAliases: async () => ({}),
}));
vi.mock("@/lib/db/repos/connectionsRepo.js", () => ({
  getProviderConnections: async () => [connection],
  readProviderCatalogs: mocks.readProviderCatalogs,
  saveProviderCatalog: mocks.saveProviderCatalog,
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/lib/network/connectionProxy", () => ({ resolveConnectionProxyConfig: async () => ({}) }));

import { POST } from "../../src/app/api/provider-nodes/route.js";
import { PUT } from "../../src/app/api/provider-nodes/[id]/route.js";
import { testSingleConnection } from "../../src/app/api/providers/[id]/test/testUtils.js";
import { buildModelsList } from "../../src/app/api/v1/models/route.js";
import { getProviderCatalog } from "../../src/lib/modelCatalog/sync.js";

const modelsUrl = "https://api.tokenrouter.com/v1/models";
const node = {
  id: "openai-compatible-chat-test",
  type: "openai-compatible",
  name: "Custom provider",
  prefix: "custom-gateway",
  apiType: "chat",
  baseUrl: "https://gateway.example/v1",
};

function request(method, prefix) {
  return new Request("http://localhost/api/provider-nodes", {
    method,
    body: JSON.stringify({ ...node, prefix }),
  });
}

describe("TokenRouter provider wiring", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ data: [] })));
    mocks.getProviderNodeById.mockResolvedValue(node);
    mocks.createProviderNode.mockImplementation(async (data) => data);
    mocks.updateProviderNode.mockImplementation(async (id, data) => ({ id, ...data }));
  });

  afterEach(() => vi.unstubAllGlobals());

  it.each([200, 401])("tests a saved connection against the models endpoint (%s)", async (status) => {
    fetch.mockResolvedValueOnce(new Response(null, { status }));
    const result = await testSingleConnection(connection.id);
    expect(result.valid).toBe(status === 200);
    expect(fetch).toHaveBeenCalledWith(modelsUrl, expect.objectContaining({
      headers: { Authorization: "Bearer test-key" },
    }));
  });

  it("publishes models from the authenticated provider catalog", async () => {
    const id = "upstream/new-model";
    fetch.mockImplementation(async (url) => Response.json({
      data: url === modelsUrl ? [{ id }] : [],
    }));
    let savedCatalog = new Map();
    mocks.readProviderCatalogs.mockImplementation(async (providers) => (
      new Map([...savedCatalog].filter(([provider]) => providers.has(provider)))
    ));
    mocks.saveProviderCatalog.mockImplementation(async (_, catalog) => {
      savedCatalog = new Map([[catalog.provider, catalog]]);
      return true;
    });

    await getProviderCatalog("tokenrouter", true);
    expect(fetch).toHaveBeenCalledWith(modelsUrl, expect.objectContaining({
      headers: expect.objectContaining({ Authorization: "Bearer test-key" }),
    }));
    expect(await buildModelsList(["llm"])).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: `tokenrouter/${id}` }),
    ]));
  });

  it.each([" tokenrouter ", "tr"])("rejects creating or renaming a node to the reserved prefix %s", async (prefix) => {
    const created = await POST(request("POST", prefix));
    const updated = await PUT(request("PUT", prefix), { params: { id: node.id } });
    expect(created.status).toBe(400);
    expect(updated.status).toBe(400);
    expect(mocks.createProviderNode).not.toHaveBeenCalled();
    expect(mocks.updateProviderNode).not.toHaveBeenCalled();
  });

  it("lets an existing node with a reserved prefix be renamed", async () => {
    mocks.getProviderNodeById.mockResolvedValue({ ...node, prefix: "tr" });
    const updated = await PUT(request("PUT", "my-tokenrouter"), { params: { id: node.id } });
    expect(updated.status).toBe(200);
    expect(mocks.updateProviderNode).toHaveBeenCalledWith(node.id, expect.objectContaining({ prefix: "my-tokenrouter" }));
  });
});
