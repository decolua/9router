import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/localDb", () => ({ getSettings: vi.fn() }));
import { getSettings } from "@/lib/localDb";
vi.mock("@/app/api/v1/models/route.js", () => ({ buildModelsList: vi.fn() }));
vi.mock("@/sse/services/keyAccess.js", () => ({
  getKeyAccessContext: vi.fn(),
  filterModelsListForKey: vi.fn(),
}));

import { GET, OPTIONS } from "@/app/api/tags/route.js";
import { buildModelsList } from "@/app/api/v1/models/route.js";
import { filterModelsListForKey, getKeyAccessContext } from "@/sse/services/keyAccess.js";

const LISTED = [{ id: "ollama/gpt-oss:120b", created: 1_700_000_000 }, { id: "team-combo", owned_by: "combo" }, { id: "xai/grok-4" }];

function tagsRequest() {
  return new Request("http://localhost:20128/api/tags");
}

describe("GET /api/tags", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getSettings).mockResolvedValue({});
    vi.mocked(buildModelsList).mockResolvedValue(LISTED);
    vi.mocked(getKeyAccessContext).mockResolvedValue(null);
    vi.mocked(filterModelsListForKey).mockImplementation(async (ctx, list) => (
      ctx?.restricted ? list.filter((entry) => ctx.allow.includes(entry.id)) : list
    ));
  });

  it("defaults to chat combos without fetching other catalogs", async () => {
    const body = await (await GET(tagsRequest())).json();
    expect(body.models.map(m => m.name)).toEqual(["team-combo"]);
    expect(buildModelsList).toHaveBeenCalledExactlyOnceWith(["llm"], { skipDynamicFetch: true });
  });

  it("does not leak a disallowed combo", async () => {
    vi.mocked(getKeyAccessContext).mockResolvedValue({ restricted: true, allow: ["xai/grok-4"] });
    expect((await (await GET(tagsRequest())).json()).models).toEqual([]);
  });

  it("lists every chat model for a caller without a restricted key in all mode", async () => {
    vi.mocked(getSettings).mockResolvedValue({ ollamaDiscovery: "all" });
    const response = await GET(tagsRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.models.map((m) => m.name)).toEqual(["ollama/gpt-oss:120b", "team-combo", "xai/grok-4"]);
    expect(buildModelsList).toHaveBeenCalledWith(["llm"]);
  });

  it("lists only what a restricted key may use in all mode", async () => {
    vi.mocked(getSettings).mockResolvedValue({ ollamaDiscovery: "all" });
    vi.mocked(getKeyAccessContext).mockResolvedValue({ restricted: true, allow: ["team-combo"] });

    const body = await (await GET(tagsRequest())).json();

    expect(body.models.map((m) => m.name)).toEqual(["team-combo"]);
  });

  it("returns the denial and builds no catalog for a key that is over its limit", async () => {
    vi.mocked(getKeyAccessContext).mockResolvedValue({ denied: new Response("limit reached", { status: 429 }) });

    const response = await GET(tagsRequest());

    expect(response.status).toBe(429);
    expect(buildModelsList).not.toHaveBeenCalled();
  });

  it("emits only name, model, modified_at and details per entry", async () => {
    const body = await (await GET(tagsRequest())).json();

    expect(Object.keys(body.models[0]).sort()).toEqual(["details", "model", "modified_at", "name"]);
  });

  it("answers 500 with CORS headers when the model list cannot be built", async () => {
    vi.mocked(buildModelsList).mockRejectedValue(new Error("catalog down"));
    vi.spyOn(console, "log").mockImplementation(() => {});

    const response = await GET(tagsRequest());

    expect(response.status).toBe(500);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect((await response.json()).error).toBe("internal error");
  });

  it("answers 500 with an error string when the failure has no message", async () => {
    vi.mocked(buildModelsList).mockRejectedValue({});
    vi.spyOn(console, "log").mockImplementation(() => {});

    expect(await (await GET(tagsRequest())).json()).toEqual({ error: "internal error" });
  });

  it("answers the CORS preflight without a body", async () => {
    const response = await OPTIONS();

    expect(response.status).toBe(200);
    expect(response.headers.get("Access-Control-Allow-Methods")).toBe("GET, OPTIONS");
  });
});
