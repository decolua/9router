import { describe, it, expect, vi } from "vitest";
import { matcher, priceFields } from "../../open-sse/services/discoveryFilter.js";

const rows = [
  { id: "org/chat", pricing: { prompt: "0", completion: 0 } },
  { id: "org/paid:free", pricing: { prompt: 0, completion: "0.001" } },
  { id: "org/x:free" }, { id: "org/preview-free" },
  { id: "unknown", pricing: { prompt: "", completion: null } },
];
const ids = filter => rows.filter(matcher(filter)).map(m => m.id);
describe("provider discovery", () => {
  it("uses prices before markers and excludes unknown prices from paid", () => {
    expect(ids({ mode: "free", marker: "-free" })).toEqual(["org/chat", "org/x:free", "org/preview-free"]);
    expect(ids({ mode: "paid" })).toEqual(["org/paid:free"]);
    expect(ids({ mode: ":free" })).toEqual(["org/paid:free", "org/x:free"]);
    expect(priceFields({ pricing: { prompt: "0" } })).toEqual({});
  });
  it("applies anchored globs, literal punctuation, exclusions and bounds", () => {
    expect(ids({ include: "org/*free", exclude: "*preview*" })).toEqual(["org/paid:free", "org/x:free"]);
    expect(ids({ include: "org/.*" })).toEqual([]);
    expect(ids({ include: "unknown*known" })).toEqual([]);
    expect(() => matcher({ mode: "typo" })).toThrow();
    expect(() => matcher({ include: "*".repeat(257) })).toThrow();
  });
});

const state = vi.hoisted(() => ({ saved: {}, catalog: vi.fn() }));
vi.mock("@/lib/modelCatalog/sync", () => ({ getProviderCatalog: state.catalog }));
vi.mock("@/lib/modelCatalog/filters", () => ({ discoveryFilters: {
  getAll: async () => state.saved,
  get: async id => state.saved[id] || {},
  set: async (id, filter) => { state.saved[id] = filter; },
} }));
const { GET, PUT } = await import("../../src/app/api/providers/discovery/route.js");
it("previews without saving, filters new arrivals and keeps policy on failure", async () => {
  const url = "http://localhost/api/providers/discovery?provider=cline";
  const save = mode => PUT(new Request(url, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode }) }));
  state.catalog.mockResolvedValue({ models: rows });
  expect((await (await GET(new Request(url + "&mode=paid"))).json()).models).toEqual([rows[1]]);
  expect(state.saved).toEqual({});
  expect((await save("free")).status).toBe(200);
  state.catalog.mockResolvedValue({ models: [{ id: "new:free" }, ...rows] });
  expect((await (await GET(new Request(url))).json()).models).toHaveLength(3);
  state.catalog.mockResolvedValue({ models: rows, warning: "stale" });
  expect((await save("paid")).status).toBe(502);
  expect(state.saved.cline.mode).toBe("free");
});

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: async () => [{ id: "c", provider: "openrouter", isActive: true }],
  getCombos: async () => [], getCustomModels: async () => [], getModelAliases: async () => ({}),
}));
vi.mock("@/lib/db/repos/connectionsRepo.js", () => ({
  readProviderCatalogs: async () => new Map([["openrouter", {
    models: [...rows, { id: "disabled:free" }, { id: "private:free" }],
  }]]),
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({ openrouter: ["disabled:free"] }) }));
vi.mock("@/sse/services/keyAccess.js", () => ({
  getKeyAccessContext: async () => ({}),
  filterModelsListForKey: async (_, list) => list.filter(m => !m.id.endsWith("private:free")),
}));
it("intersects public query with policy, disabled models and key limits", async () => {
  const { GET: list } = await import("../../src/app/api/v1/models/route.js");
  const request = mode => list(new Request("http://localhost/v1/models?filter=" + mode));
  state.saved.openrouter = { mode: "free" };
  expect((await (await request("paid")).json()).data).toEqual([]);
  const data = (await (await request("free")).json()).data;
  expect(data.map(m => m.id.slice(m.id.indexOf("/") + 1))).toEqual(["org/chat", "org/x:free"]);
  expect((await request("typo")).status).toBe(400);
});

it("uses loopback for CLI preview and saves only on explicit import", async () => {
  const { run } = await import("../../cli/src/cli/commands/models.js");
  const fetch = vi.fn(async () => Response.json({ models: [] }));
  vi.stubGlobal("fetch", fetch);
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await run(["list", "--provider", "cline", "--filter", "free"]);
    const [url, init] = fetch.mock.calls[0];
    expect(url.host).toBe("127.0.0.1:20128");
    expect(url.searchParams.get("mode")).toBe("free");
    expect(init.method).toBe("GET");
    await run(["import", "--provider", "cline", "--include", "*/foo*"]);
    expect(fetch.mock.calls[1][1].method).toBe("PUT");
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ include: "*/foo*" });
    await expect(run(["import", "--provider", "cline"])).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    output.mockRestore();
    vi.unstubAllGlobals();
  }
});
