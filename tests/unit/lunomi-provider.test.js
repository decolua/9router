import { afterEach, describe, expect, it, vi } from "vitest";

import lunomi from "../../open-sse/providers/registry/lunomi.js";
import { PROVIDERS, PROVIDER_MODELS } from "../../open-sse/providers/index.js";
import { parseModel } from "../../open-sse/services/model.js";

vi.mock("@/models", () => ({ getProviderNodeById: vi.fn() }));
vi.mock("next/server", () => ({
  NextResponse: { json: (body, init = {}) => Response.json(body, init) },
}));
const { POST } = await import("../../src/app/api/providers/validate/route.js");

afterEach(() => vi.unstubAllGlobals());

describe("Lunomi chat", () => {
  it("preserves each reasoning and direct-answer model ID through routing", () => {
    const models = ["deepseek-v4.1-flash-uncensored", "qwen4-35b-a3b-uncensored"]
      .flatMap((id) => [id, id + "-nothink"]);
    expect(PROVIDER_MODELS.lunomi.map((m) => m.id)).toEqual(models);
    for (const model of models) {
      expect(parseModel("lunomi/" + model)).toMatchObject({ provider: "lunomi", model });
    }
    expect(PROVIDERS.lunomi.baseUrl).toBe("https://api.lunomi.io/v1/chat/completions");
    expect(lunomi.modelsFetcher.url).toBe("https://api.lunomi.io/v1/models");
  });

  it.each([200, 401, 429])("validates against the catalog without a chat request (HTTP %i)", async (status) => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ data: [] }, { status }));
    vi.stubGlobal("fetch", fetchMock);
    const request = new Request("http://localhost/api/providers/validate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "lunomi", apiKey: "test-fixture" }),
    });
    const response = await POST(request);
    expect((await response.json()).valid).toBe(status === 200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.lunomi.io/v1/models");
    expect(options.headers.Authorization).toBe("Bearer test-fixture");
    expect(options.method ?? "GET").toBe("GET");
    expect(options.body).toBeUndefined();
  });
});
