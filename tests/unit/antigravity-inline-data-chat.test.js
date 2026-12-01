import { describe, expect, it, vi } from "vitest";
import "../translator/registerAll.js";

const { executeMock } = vi.hoisted(() => ({ executeMock: vi.fn() }));

vi.mock("../../open-sse/executors/index.js", () => ({
  getExecutor: () => ({ noAuth: true, execute: executeMock }),
}));
vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
}));

const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");

describe("Antigravity inline data validation in chat", () => {
  it.each([
    ["codex", "gpt-6.1-sol", "input", "input_text"],
    ["claude-code", "claude-opus-5-5", "messages", "text"],
  ])("sends the decoded attachment to the %s executor", async (provider, model, field, type) => {
    executeMock.mockReset();
    executeMock.mockResolvedValue({
      response: new Response('{"error":{"message":"test response"}}', { status: 400 }),
      url: "https://example.test",
      headers: {},
    });
    await handleChatCore({
      body: {
        userAgent: "antigravity",
        request: { contents: [{ role: "user", parts: [
          { text: "Read:" },
          { inlineData: { mimeType: "text/markdown", data: Buffer.from("# Hướng dẫn").toString("base64") } },
        ] }] },
      },
      modelInfo: { provider, model },
      credentials: { accessToken: "test-token", providerSpecificData: {} },
      connectionId: "test-connection",
    });

    expect(executeMock).toHaveBeenCalledOnce();
    const outbound = executeMock.mock.calls[0][0].body[field][0].content;
    expect(outbound).toContainEqual({ type, text: "# Hướng dẫn" });
    expect(JSON.stringify(outbound)).not.toContain("image_url");
  });

  it.each([
    [{ mimeType: "application/octet-stream", data: "AAEC" }, "Unsupported inline data media type"],
    [{ mimeType: "text/plain", data: "not base64!" }, "Invalid inline text data or charset"],
  ])("returns a request error without calling the provider", async (inlineData, message) => {
    executeMock.mockClear();
    const result = await handleChatCore({
      body: {
        userAgent: "antigravity",
        request: { contents: [{ role: "user", parts: [{ text: "Read:" }, { inlineData }] }] },
      },
      modelInfo: { provider: "codex", model: "gpt-6.1-sol" },
      credentials: { accessToken: "test-token", providerSpecificData: {} },
      connectionId: "test-connection",
    });

    expect(result.success).toBe(false);
    expect(result.status).toBe(400);
    expect((await result.response.json()).error.message).toBe(message);
    expect(executeMock).not.toHaveBeenCalled();
  });
});
