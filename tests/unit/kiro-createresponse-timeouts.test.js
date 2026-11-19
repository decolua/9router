import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const proxyAwareFetch = vi.fn();
vi.mock("open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: (...args) => proxyAwareFetch(...args),
}));

describe("KiroExecutor.executeCreateResponse stream timeouts", () => {
  beforeEach(() => {
    proxyAwareFetch.mockReset();
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("applies the shared streaming timeout budgets to CreateResponse calls", async () => {
    vi.stubEnv("STREAM_HEADERS_TIMEOUT_MS", "45000");
    vi.stubEnv("STREAM_FIRST_CHUNK_TIMEOUT_MS", "120000");
    vi.stubEnv("STREAM_STALL_TIMEOUT_MS", "180000");

    const { KiroExecutor } = await import("open-sse/executors/kiro.js");
    proxyAwareFetch.mockResolvedValue(new Response("", { status: 200 }));

    const executor = new KiroExecutor();
    await executor.executeCreateResponse({
      model: "kr/claude-opus-5.5",
      body: {
        conversationState: {
          currentMessage: { userInputMessage: { content: "hi" } },
        },
      },
      credentials: { accessToken: "tok" },
    });

    expect(proxyAwareFetch).toHaveBeenCalledTimes(1);
    const [, init] = proxyAwareFetch.mock.calls[0];
    expect(init).toMatchObject({
      streamHeadersTimeoutMs: 45000,
      streamBodyTimeoutMs: 180000,
    });
  });
});
