import { afterEach, expect, test, vi } from "vitest";
import { getModelsByProviderId } from "open-sse/config/providerModels.js";
import { getExecutor } from "open-sse/executors/index.js";
import { parseModel } from "open-sse/services/model.js";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { getProviderConnectionById } from "@/models";
import { getProviderConnections } from "@/lib/db/repos/connectionsRepo.js";
import { POST as validateProvider } from "../../src/app/api/providers/validate/route.js";
import { GET as listModels } from "../../src/app/api/providers/[id]/models/route.js";

vi.mock("@/models", async (importOriginal) => ({
  ...await importOriginal(),
  getProviderConnectionById: vi.fn(),
}));
vi.mock("@/lib/db/repos/connectionsRepo.js", async (importOriginal) => ({
  ...await importOriginal(),
  getProviderConnections: vi.fn(),
  readProviderCatalogs: async () => new Map(),
  saveProviderCatalog: async () => true,
}));

const key = "fixture-stepfun";
const upstreamModels = "https://api.stepfun.ai/v1/models";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

test("resolves the provider and executes an OpenAI-compatible chat request against StepFun", async () => {
  const { provider, model } = parseModel("stepfun/step-5");
  expect(provider).toBe("stepfun");
  expect(model).toBe("step-5");
  const executor = getExecutor(provider);
  const directFetch = vi.fn().mockResolvedValue(Response.json({ choices: [{ message: { content: "Hello" } }] }));
  const body = { model, messages: [{ role: "user", content: "Hello" }], stream: false };
  const result = await executor.execute({ model, body, stream: false, credentials: { apiKey: key }, directFetch });
  expect(result.response.status).toBe(200);
  const [url, options] = directFetch.mock.lastCall;
  expect(url).toBe("https://api.stepfun.ai/v1/chat/completions");
  expect(new Headers(options.headers).get("Authorization")).toBe(`Bearer ${key}`);
  expect(JSON.parse(options.body)).toMatchObject(body);
  expect(getModelsByProviderId(provider).map(({ id }) => id)).toEqual([
    "step-5", "step-5-preview", "step-3.7-flash", "step-3.5-flash", "step-3.5-flash-2603",
  ]);
  expect(getCapabilitiesForModel(provider, model)).toMatchObject({ vision: true, videoInput: true, tools: true });
  expect(getCapabilitiesForModel(provider, "step-3.5-flash")).toMatchObject({ vision: false, reasoning: true, tools: true });
});

test.each([200, 401])("validates the StepFun API key against its live model catalog (%i)", async (status) => {
  const fetcher = vi.fn().mockResolvedValue(new Response(null, { status }));
  vi.stubGlobal("fetch", fetcher);
  const response = await validateProvider(new Request("http://localhost/api/providers/validate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ provider: "stepfun", apiKey: key }),
  }));
  expect(await response.json()).toMatchObject({ valid: status === 200 });
  expect(fetcher).toHaveBeenCalledOnce();
  const [url, options] = fetcher.mock.lastCall;
  expect(url).toBe(upstreamModels);
  expect(new Headers(options.headers).get("Authorization")).toBe(`Bearer ${key}`);
});

test("saved-connection model discovery returns available StepFun chat models only", async () => {
  const connection = { id: "step-connection", provider: "stepfun", apiKey: key, isActive: true };
  getProviderConnectionById.mockResolvedValue(connection);
  getProviderConnections.mockResolvedValue([connection]);
  const fetcher = vi.fn().mockResolvedValue(Response.json({
    object: "list",
    data: [{ id: "step-3.7-flash" }, { id: "stepaudio-3-tts" }, { id: "step-5" }],
  }));
  vi.stubGlobal("fetch", fetcher);
  const response = await listModels(new Request("http://localhost/api/providers/step-connection/models"),
    { params: Promise.resolve({ id: "step-connection" }) });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    provider: "stepfun",
    connectionId: "step-connection",
    models: [{ id: "step-5", name: "Step 5" }, { id: "step-3.7-flash", name: "Step 3.7 Flash" }],
  });
  expect(fetcher.mock.lastCall[0]).toBe(upstreamModels);
  expect(new Headers(fetcher.mock.lastCall[1].headers).get("Authorization")).toBe(`Bearer ${key}`);
});
