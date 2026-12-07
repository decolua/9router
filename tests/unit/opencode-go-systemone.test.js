import { afterEach, describe, expect, it, vi } from "vitest";
import { handleSystemoneCore } from "../../open-sse/handlers/systemoneCore.js";

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: vi.fn(async () => [{ provider: "opencode-go", isActive: true }]),
  getCombos: vi.fn(async () => []),
  getCustomModels: vi.fn(async () => []),
  getModelAliases: vi.fn(async () => ({})),
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: vi.fn(async () => ({})) }));

const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");
const model = "jev-1.14";
const alias = `ocg/${model}`;

afterEach(() => vi.unstubAllGlobals());

describe("OpenCode Go System One", () => {
  it("lists Jev in System One and keeps it out of the text-model catalog", async () => {
    const systemone = await buildModelsList(["systemone"], { skipDynamicFetch: true });
    const chat = await buildModelsList(["llm"], { skipDynamicFetch: true });
    expect(systemone).toEqual(expect.arrayContaining([expect.objectContaining({ id: alias })]));
    expect(chat.map((entry) => entry.id)).not.toContain(alias);
  });

  it("posts Jev requests with Go bearer auth and returns decision data and usage", async () => {
    const request = {
      model: alias,
      state: "Example",
      questions: { match: { type: "noul", instructions: "Does the example match?" } },
    };
    const reply = {
      answers: { match: { type: "noul", noul: 0.9 } },
      usage: { input_tokens: 23, output_tokens: 4, opencode: { billing_source: "allowance" } },
    };
    const fetchMock = vi.fn(async () => Response.json(reply));
    vi.stubGlobal("fetch", fetchMock);

    const result = await handleSystemoneCore({
      body: request,
      modelInfo: { provider: "opencode-go", model },
      credentials: { apiKey: "go-test-key" },
    });

    expect(result.success).toBe(true);
    const [url, init] = fetchMock.mock.lastCall;
    expect(url).toBe("https://opencode.ai/inference/go/systemone/v1/systemone");
    expect(init.method).toBe("POST");
    expect(init.headers.Authorization).toBe("Bearer go-test-key");
    expect(init.headers["x-opencode-session"]).toBeUndefined();
    expect(JSON.parse(init.body)).toEqual({ ...request, model });
    expect(await result.response.json()).toEqual(reply);
    expect(result.usage).toEqual({ prompt_tokens: 23, completion_tokens: 4 });
  });
});
