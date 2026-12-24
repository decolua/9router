import { afterEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ connection: null }));
vi.mock("@/lib/localDb", () => ({
  getProviderConnections: async () => [db.connection],
  getCombos: async () => [],
  getCustomModels: async () => [],
  getModelAliases: async () => ({}),
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/models", () => ({ getProviderConnectionById: async () => db.connection }));

import { resolveMiniMaxModels } from "../../open-sse/services/minimaxModels.js";
import { buildModelsList } from "@/app/api/v1/models/route.js";
import { GET as getDashboardModels } from "@/app/api/providers/[id]/models/route.js";

const OPENAI = "https://api.minimax.io/v1/models";
const ANTHROPIC = "https://api.minimax.io/anthropic/v1/models";
const connection = (id) => ({ id, provider: "minimax", apiKey: `fixture-${id}`, isActive: true });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("MiniMax live discovery", () => {
  it("merges both authenticated catalogs, deduplicates, and preserves non-chat models", async () => {
    const fetchImpl = vi.fn(async (url) => Response.json({
      data: url === OPENAI
        ? [{ id: "MiniMax-M3.1-Flash" }, { id: "MiniMax-OpenAI-Only" }, { id: null }]
        : [{ id: "MiniMax-M3.1-Flash", display_name: "M3.1 Flash" }, { id: "MiniMax-Messages-Only" }],
    }));
    const conn = connection("merge");
    const result = await resolveMiniMaxModels(conn, fetchImpl);
    expect(fetchImpl).toHaveBeenCalledWith(OPENAI, expect.objectContaining({
      headers: { Authorization: "Bearer fixture-merge" }, redirect: "error",
    }));
    expect(fetchImpl).toHaveBeenCalledWith(ANTHROPIC, expect.objectContaining({
      headers: { "x-api-key": "fixture-merge", "anthropic-version": "2023-06-01" },
    }));
    expect(result.models.filter(({ id }) => id === "MiniMax-M3.1-Flash")).toEqual([
      { id: "MiniMax-M3.1-Flash", name: "M3.1 Flash" },
    ]);
    expect(result.models.map(({ id }) => id)).toEqual(expect.arrayContaining([
      "MiniMax-OpenAI-Only", "MiniMax-Messages-Only", "speech-2.8-hd",
    ]));
    expect(JSON.stringify(result)).not.toContain(conn.apiKey);
    await resolveMiniMaxModels(conn, fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("keeps the previous protocol list if only that endpoint fails on refresh", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1000);
    const conn = connection("stale");
    const first = (url) => Response.json({ data: [{ id: url === OPENAI ? "MiniMax-A" : "MiniMax-B" }] });
    await resolveMiniMaxModels(conn, first);
    now.mockReturnValue(701000);
    const result = await resolveMiniMaxModels(conn, (url) => url === OPENAI
      ? new Response(null, { status: 503 })
      : Response.json({ data: [{ id: "MiniMax-C" }] }));
    const ids = result.models.map(({ id }) => id);
    expect(ids).toEqual(expect.arrayContaining(["MiniMax-A", "MiniMax-C"]));
    expect(ids).not.toContain("MiniMax-B");
  });

  it("publishes live IDs in both route lists and honors the explicit gateway model selection", async () => {
    db.connection = connection("routes");
    vi.stubGlobal("fetch", async () => Response.json({ data: [{ id: "MiniMax-Newly-Listed" }] }));
    const gateway = await buildModelsList(["llm"]);
    expect(gateway.some(({ id }) => id === "minimax/MiniMax-Newly-Listed")).toBe(true);
    const req = new Request("http://localhost/api/providers/routes/models");
    const reply = await getDashboardModels(req, { params: Promise.resolve({ id: "routes" }) });
    expect(reply.status).toBe(200);
    expect((await reply.json()).models.some(({ id }) => id === "MiniMax-Newly-Listed")).toBe(true);
    db.connection.providerSpecificData = { enabledModels: ["MiniMax-M4"] };
    const restricted = await buildModelsList(["llm"]);
    expect(restricted.some(({ id }) => id === "minimax/MiniMax-Newly-Listed")).toBe(false);
  });

  it("falls back to the static list when both endpoints fail on first use", async () => {
    db.connection = connection("offline");
    vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }));
    const gateway = await buildModelsList(["llm"]);
    expect(gateway.some(({ id }) => id === "minimax/MiniMax-M3.1-Flash")).toBe(true);
  });
});
