import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/app/api/v1/models/route.js", () => ({ buildModelsList: vi.fn() }));
vi.mock("@/sse/services/keyAccess.js", () => ({
  getKeyAccessContext: vi.fn(),
  filterModelsListForKey: vi.fn(),
}));

import { OPTIONS, POST } from "@/app/api/show/route.js";
import { buildModelsList } from "@/app/api/v1/models/route.js";
import { filterModelsListForKey, getKeyAccessContext } from "@/sse/services/keyAccess.js";

const LISTED = [
  { id: "ollama/gpt-oss:120b", context_length: 131072, capabilities: { tools: true } },
  { id: "team-combo" },
];

function showRequest(body) {
  return new Request("http://localhost:20128/api/show", {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("POST /api/show", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(buildModelsList).mockResolvedValue(LISTED);
    vi.mocked(getKeyAccessContext).mockResolvedValue(null);
    vi.mocked(filterModelsListForKey).mockImplementation(async (ctx, list) => (
      ctx?.restricted ? list.filter((entry) => ctx.allow.includes(entry.id)) : list
    ));
  });

  it("reports thinking controls and context together on a verbose discovery request", async () => {
    vi.mocked(buildModelsList).mockResolvedValue([{
      id: "team-combo",
      context_length: 1000000,
      capabilities: { reasoning: true, tools: true, vision: true },
      thinking_levels: ["none", "low", "medium", "high"],
    }]);
    const response = await POST(showRequest({ model: "team-combo", verbose: true }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      capabilities: ["completion", "tools", "vision", "thinking"],
      model_info: { "9router.context_length": 1000000 },
      thinking: { values: [false, "low", "medium", "high"], default: "medium" },
    });
  });

  it("returns the context length and capabilities of a listed model", async () => {
    const response = await POST(showRequest({ model: "ollama/gpt-oss:120b" }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.model_info["ollama.context_length"]).toBe(131072);
    expect(body.capabilities).toEqual(["completion", "tools"]);
  });

  it("accepts the legacy name field", async () => {
    const response = await POST(showRequest({ name: "team-combo" }));

    expect(response.status).toBe(200);
  });

  it("answers 404 for a model that is not on the list", async () => {
    const response = await POST(showRequest({ model: "nope" }));

    expect(response.status).toBe(404);
  });

  it("answers 404 for a model the restricted key may not use", async () => {
    vi.mocked(getKeyAccessContext).mockResolvedValue({ restricted: true, allow: ["team-combo"] });

    const response = await POST(showRequest({ model: "ollama/gpt-oss:120b" }));

    expect(response.status).toBe(404);
  });

  it("answers 400 when the body is not JSON", async () => {
    expect((await POST(showRequest("not json"))).status).toBe(400);
  });

  it("answers 400 when no model is named", async () => {
    expect((await POST(showRequest({}))).status).toBe(400);
  });

  it("returns the denial and builds no catalog for a key that is over its limit", async () => {
    vi.mocked(getKeyAccessContext).mockResolvedValue({ denied: new Response("limit reached", { status: 429 }) });

    const response = await POST(showRequest({ model: "team-combo" }));

    expect(response.status).toBe(429);
    expect(buildModelsList).not.toHaveBeenCalled();
  });

  it("answers 500 with CORS headers when the model list cannot be built", async () => {
    vi.mocked(buildModelsList).mockRejectedValue(new Error("catalog down"));
    vi.spyOn(console, "log").mockImplementation(() => {});

    const response = await POST(showRequest({ model: "team-combo" }));

    expect(response.status).toBe(500);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });

  it("answers the CORS preflight", async () => {
    expect((await OPTIONS()).headers.get("Access-Control-Allow-Methods")).toContain("POST");
  });
});
