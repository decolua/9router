// handleChatCore must turn an account-scoped in-stream Responses failure into an
// HTTP error (so the account loop rotates keys), and leave executors that inspect
// their own stream start (Codex) to their own policy.
import { describe, it, expect, vi, beforeEach } from "vitest";

const { executor } = vi.hoisted(() => ({
  executor: { noAuth: true, inspectsStreamStart: false, execute: null },
}));

vi.mock("../../open-sse/executors/index.js", () => ({ getExecutor: () => executor }));

vi.mock("../../open-sse/utils/requestLogger.js", () => ({
  createRequestLogger: async () => ({
    logClientRawRequest: vi.fn(),
    logRawRequest: vi.fn(),
    logTargetRequest: vi.fn(),
    logProviderResponse: vi.fn(),
    logConvertedResponse: vi.fn(),
    logError: vi.fn(),
  }),
}));

vi.mock("uuid", () => ({ v4: () => "00000000-0000-4000-8000-000000000000" }));

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));

vi.mock("../../open-sse/translator/concerns/image.js", () => ({
  encodeDataUri: (mimeType, base64) => `data:${mimeType};base64,${base64}`,
  parseDataUri: () => null,
  fetchImageAsBase64: async () => null,
}));

const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
const { checkFallbackError } = await import("../../open-sse/services/accountFallback.js");
const { getProviderModels } = await import("../../open-sse/config/providerModels.js");

const MODEL = getProviderModels("kimi")[0].id;
const message = "You have no credits remaining. Add credits to continue using the API.";
const created = 'event: response.created\ndata: {"type":"response.created","response":{"id":"r"}}\n\n';
const failed = `event: response.failed\ndata: ${JSON.stringify({ type: "response.failed", response: { id: "r", status: "failed", error: { message } } })}\n\n`;

const sseResponse = (text) => new Response(
  new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(text)); c.close(); } }),
  { status: 200, headers: { "content-type": "text/event-stream", "retry-after": "30" } },
);

function run(text) {
  executor.execute = vi.fn(async () => ({
    response: sseResponse(text), url: "https://example.invalid/v1/responses", headers: {}, transformedBody: null,
    responseFormat: "openai-responses",
  }));
  return handleChatCore({
    body: { model: `kimi/${MODEL}`, stream: false, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }] },
    modelInfo: { provider: "kimi", model: MODEL },
    credentials: { apiKey: "test-key", providerSpecificData: {} },
    connectionId: "responses-failure-test",
    sourceFormatOverride: "openai-responses",
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
  });
}

describe("handleChatCore + in-stream Responses failure", () => {
  beforeEach(() => { executor.inspectsStreamStart = false; });

  it("returns a 429 the account loop rotates on, keeping Retry-After", async () => {
    const result = await run(created + failed);
    expect(result.success).toBe(false);
    expect(result.status).toBe(429);
    expect(result.error).toContain("no credits remaining");
    expect(result.response.headers.get("retry-after")).toBe("30");
    expect(checkFallbackError(result.status, result.error).shouldFallback).toBe(true);
  });

  it("leaves an executor that inspects its own stream start to its own policy", async () => {
    executor.inspectsStreamStart = true;
    const result = await run(created + failed);
    expect(result.success).toBe(true);
  });
});
