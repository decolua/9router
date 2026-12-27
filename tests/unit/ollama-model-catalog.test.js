import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/app/api/v1/models/route.js", () => ({ buildModelsList: vi.fn() }));
vi.mock("@/sse/services/keyAccess.js", () => ({
  getKeyAccessContext: vi.fn(),
  filterModelsListForKey: vi.fn(async (_ctx, list) => list),
}));

import { buildModelsList } from "@/app/api/v1/models/route.js";
import { getKeyAccessContext } from "@/sse/services/keyAccess.js";
import { listModelsForOllamaClient, resolveOllamaModelName } from "@/sse/services/ollamaModelCatalog.js";

const CHAT = [{ id: "team-combo" }, { id: "ollama/gpt-oss:120b" }];
const EMBEDDING = [{ id: "openai/text-embedding-3-small" }];
const request = new Request("http://localhost:20128/api/tags");

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getKeyAccessContext).mockResolvedValue(null);
  vi.mocked(buildModelsList).mockImplementation(async (kinds) => (kinds.includes("embedding") ? EMBEDDING : CHAT));
});

describe("listModelsForOllamaClient", () => {
  it("lists embedding models after the chat models, marked as embedding", async () => {
    const { models } = await listModelsForOllamaClient(request);

    expect(models.at(-1)).toEqual({ id: "openai/text-embedding-3-small", kind: "embedding" });
  });

  it("returns the denial and builds no catalog for a denied key", async () => {
    vi.mocked(getKeyAccessContext).mockResolvedValue({ denied: new Response("limit", { status: 429 }) });

    const listed = await listModelsForOllamaClient(request);

    expect([listed.denied.status, vi.mocked(buildModelsList).mock.calls.length]).toEqual([429, 0]);
  });
});

describe("resolveOllamaModelName", () => {
  it("maps name:latest to the listed bare id", async () => {
    expect(await resolveOllamaModelName(request, "team-combo:latest")).toEqual({ model: "team-combo" });
  });

  it("passes a name without :latest through without building the catalog", async () => {
    await resolveOllamaModelName(request, "team-combo");

    expect(buildModelsList).not.toHaveBeenCalled();
  });

  it("keeps a name:latest that matches no listed model", async () => {
    expect(await resolveOllamaModelName(request, "ollama-local/llama3:latest")).toEqual({ model: "ollama-local/llama3:latest" });
  });
});
