// handleChat correlation (#6305): the /v1 chat entry point must mint one short
// request id per call, echo it back in the x-request-id response header, and
// prefix all its console lines with the same id. A safe client-supplied
// x-request-id is honored; an unsafe one is replaced.
import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderCredentials: vi.fn(),
  handleChatCore: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: async () => ({ requireApiKey: false }),
  getModelAliases: async () => ({}),
  getProviderConnections: async () => [],
  getCombos: async () => [],
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: mocks.getProviderCredentials,
  markAccountUnavailable: vi.fn(async () => ({ shouldFallback: false })),
  clearAccountError: vi.fn(),
  extractApiKey: () => null,
  isValidApiKey: async () => true,
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: async (_p, c) => c,
  updateProviderCredentials: vi.fn(),
}));
vi.mock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: mocks.handleChatCore }));
vi.mock("@/lib/usageDb.js", () => ({
  saveRequestUsage: vi.fn(),
  appendRequestLog: vi.fn(),
  saveRequestDetail: vi.fn(),
  trackPendingRequest: vi.fn(),
}));

const { handleChat } = await import("../../src/sse/handlers/chat.js");

const sse = (frames) => new Response(new ReadableStream({
  start(c) { for (const f of frames) c.enqueue(new TextEncoder().encode(f)); c.close(); },
}), { status: 200, headers: { "Content-Type": "text/event-stream" } });

const post = (headers = {}) => new Request("http://localhost/v1/chat/completions", {
  method: "POST",
  headers: { "Content-Type": "application/json", ...headers },
  body: JSON.stringify({ model: "openai/gpt-x", messages: [{ role: "user", content: "hi" }] }),
});

let spies;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.handleChatCore.mockResolvedValue({ success: true, response: sse(['data: {"id":"x"}\n\n', "data: [DONE]\n\n"]) });
  mocks.getProviderCredentials.mockResolvedValue({ connectionId: "conn-1", accessToken: "t", connectionName: "acc1" });
  spies = ["log", "warn", "error"].map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
  return () => spies.forEach((s) => s.mockRestore());
});

describe("handleChat request-id correlation", () => {
  it("returns a short generated id in x-request-id and prefixes console lines", async () => {
    const res = await handleChat(post());
    const id = res.headers.get("x-request-id");
    expect(id).toMatch(/^[0-9a-f]{8}$/);

    const lines = spies.flatMap((s) => s.mock.calls.map((c) => c[0]));
    const prefixed = lines.filter((l) => l.includes(`[${id}]`));
    expect(prefixed.length).toBeGreaterThan(0);
    // Every line captured between the wrapper's own 📥 and 📤 belongs to this id
    // (the wrapper's lines included), so nothing escapes the prefix.
    const start = lines.findIndex((l) => l.includes("📥") && l.includes(`[${id}]`));
    const end = lines.findIndex((l) => l.includes("📤") && l.includes(`[${id}]`));
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
  });

  it("honors a safe client-supplied x-request-id", async () => {
    const res = await handleChat(post({ "x-request-id": "my-trace-42" }));
    expect(res.headers.get("x-request-id")).toBe("my-trace-42");
  });

  it("replaces an unsafe client-supplied x-request-id", async () => {
    const res = await handleChat(post({ "x-request-id": "drop table users; -- way too long to be a valid id at all" }));
    expect(res.headers.get("x-request-id")).toMatch(/^[0-9a-f]{8}$/);
  });
});
