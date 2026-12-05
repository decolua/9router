import { describe, it, expect, vi, beforeEach } from "vitest";

const { executeMock } = vi.hoisted(() => ({ executeMock: vi.fn() }));

vi.mock("../../open-sse/executors/index.js", () => ({
  getExecutor: () => ({ noAuth: true, execute: executeMock }),
}));
vi.mock("../../open-sse/utils/requestLogger.js", () => ({
  createRequestLogger: async () => ({
    logClientRawRequest: vi.fn(), logRawRequest: vi.fn(), logTargetRequest: vi.fn(),
    logProviderResponse: vi.fn(), logConvertedResponse: vi.fn(), logError: vi.fn(),
  }),
}));
vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
}));

const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
const { ANTISLOP_UI_PROMPTS } = await import("../../open-sse/rtk/antislopPrompts.js");

const MESSY = "keep  \n\n\n\nme";

async function sentBody(flags, headers) {
  const body = {
    model: "gpt-4o",
    stream: false,
    messages: [
      { role: "system", content: MESSY },
      { role: "user", content: MESSY },
    ],
  };
  try {
    await handleChatCore({
      body, modelInfo: { provider: "openai", model: "gpt-4o" },
      credentials: { apiKey: "test-key", providerSpecificData: {} },
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() }, connectionId: "c",
      rtkEnabled: false, headroomEnabled: false, cavemanEnabled: false, ponytailEnabled: false, pxpipeEnabled: false,
      sourceFormatOverride: "openai",
      clientRawRequest: { endpoint: "/v1/chat/completions", body, headers: { accept: "application/json", ...(headers || {}) } },
      ...flags,
    });
  } catch {
    // The mocked executor returns nothing; only the body it was handed matters here.
  }
  return executeMock.mock.calls.at(-1)?.[0]?.body;
}

const text = (m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content));

describe("Token Saver: antislop UI + lite cleanup wiring", () => {
  beforeEach(() => executeMock.mockReset());

  it("does nothing when both are off", async () => {
    const sent = await sentBody({});
    expect(text(sent.messages.find((m) => m.role === "system"))).toBe(MESSY);
    expect(JSON.stringify(sent)).not.toContain("Antislop");
  });

  it("injects the chosen antislop level when on", async () => {
    const sent = await sentBody({ antislopUiEnabled: true, antislopUiLevel: "ultra" });
    expect(text(sent.messages.find((m) => m.role === "system"))).toContain(ANTISLOP_UI_PROMPTS.ultra);
  });

  it("cleans client text when lite cleanup is on, before the prompt is injected", async () => {
    const sent = await sentBody({
      liteCleanupEnabled: true, antislopUiEnabled: true, antislopUiLevel: "lite",
    });
    const system = text(sent.messages.find((m) => m.role === "system"));
    expect(system.startsWith("keep\n\nme")).toBe(true);
    expect(system).toContain(ANTISLOP_UI_PROMPTS.lite);
    expect(sent.messages.find((m) => m.role === "user").content).toBe("keep\n\nme");
  });

  it("is skipped when the client opts out with the Token Saver header", async () => {
    const sent = await sentBody({
      liteCleanupEnabled: true, antislopUiEnabled: true, antislopUiLevel: "full",
    }, { "x-9router-token-saver": "off" });
    expect(text(sent.messages.find((m) => m.role === "system"))).toBe(MESSY);
    expect(JSON.stringify(sent)).not.toContain("Antislop");
  });
});
