// #6120: 401/403 on API-key (or otherwise non-refreshable) connections must not
// burn 3 refresh attempts with 1s+2s backoff. Executors signal "nothing to
// refresh" by returning false from refreshCredentials; refreshWithRetry stops
// immediately on that sentinel instead of treating it as a retryable failure.
import { describe, it, expect, vi } from "vitest";

describe("refreshWithRetry no-retry sentinel (#6120)", () => {
  it("stops immediately when refreshFn returns false: 1 call, no 'All attempts failed' log", async () => {
    const { refreshWithRetry } = await import("../../open-sse/services/tokenRefresh.js");
    const log = { debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const fn = vi.fn().mockResolvedValue(false);
    const start = Date.now();

    await expect(refreshWithRetry(fn, 3, log)).resolves.toBeNull();
    expect(fn).toHaveBeenCalledTimes(1);
    expect(Date.now() - start).toBeLessThan(500);
    expect(log.error).not.toHaveBeenCalled();
  });

  it("still retries 3x when refreshFn returns null (transient failure)", async () => {
    const { refreshWithRetry } = await import("../../open-sse/services/tokenRefresh.js");
    const fn = vi.fn().mockResolvedValue(null);
    const start = Date.now();

    await expect(refreshWithRetry(fn, 3, null)).resolves.toBeNull();
    expect(fn).toHaveBeenCalledTimes(3);
    expect(Date.now() - start).toBeGreaterThanOrEqual(2900); // 1s + 2s backoff
  }, 10000);

  it("still retries when refreshFn throws", async () => {
    const { refreshWithRetry } = await import("../../open-sse/services/tokenRefresh.js");
    const fn = vi.fn().mockRejectedValue(new Error("boom"));

    await expect(refreshWithRetry(fn, 2, null)).resolves.toBeNull();
    expect(fn).toHaveBeenCalledTimes(2);
  }, 10000);

  it("returns truthy result on first success without retrying", async () => {
    const { refreshWithRetry } = await import("../../open-sse/services/tokenRefresh.js");
    const fn = vi.fn().mockResolvedValue({ accessToken: "tok" });

    await expect(refreshWithRetry(fn, 3, null)).resolves.toEqual({ accessToken: "tok" });
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe("executors return false when there is nothing to refresh (#6120)", () => {
  it("BaseExecutor no-op refresh returns false", async () => {
    const { BaseExecutor } = await import("../../open-sse/executors/base.js");
    const ex = new BaseExecutor("some-provider", {});
    await expect(ex.refreshCredentials({ apiKey: "k" }, null)).resolves.toBe(false);
  });

  it("DefaultExecutor (API-key / OpenAI-compatible) returns false without refreshToken", async () => {
    const { DefaultExecutor } = await import("../../open-sse/executors/default.js");
    const ex = new DefaultExecutor("openai-compatible-custom");
    await expect(ex.refreshCredentials({ apiKey: "k" }, null)).resolves.toBe(false);
  });

  // Direct file imports with literal paths: executors/index.js pulls in
  // src/lib/db transitively, and variable import() paths don't resolve here.
  const cases = [
    ["zed", async () => (await import("../../open-sse/executors/zed.js")).default, null, { accessToken: "t" }],
    ["trae", async () => (await import("../../open-sse/executors/trae.js")).default, null, { accessToken: "t" }],
    ["windsurf", async () => (await import("../../open-sse/executors/windsurf.js")).WindsurfExecutor, null, { accessToken: "t" }],
    ["qoder", async () => (await import("../../open-sse/executors/qoder.js")).QoderExecutor, "qoder", { accessToken: "t" }],
    ["codex", async () => (await import("../../open-sse/executors/codex.js")).CodexExecutor, null, { apiKey: "k" }],
    ["kiro", async () => (await import("../../open-sse/executors/kiro.js")).KiroExecutor, null, { apiKey: "k" }],
    ["antigravity", async () => (await import("../../open-sse/executors/antigravity.js")).AntigravityExecutor, null, { apiKey: "k" }],
    ["gemini-cli", async () => (await import("../../open-sse/executors/gemini-cli.js")).GeminiCLIExecutor, null, { apiKey: "k" }],
    ["grok-cli", async () => (await import("../../open-sse/executors/grok-cli.js")).GrokCliExecutor, null, { apiKey: "k" }],
    // Vertex mints from service-account JSON in apiKey — plain API key has nothing to mint from
    ["vertex", async () => (await import("../../open-sse/executors/vertex.js")).VertexExecutor, "vertex", { apiKey: "plain-key" }],
    // MiniMax lease auth and OAuth both inapplicable without lease/refreshToken
    ["minimax-code", async () => (await import("../../open-sse/executors/minimax-code.js")).MinimaxCodeExecutor, "minimax-code", { apiKey: "k" }],
    // Copilot mint needs a GitHub accessToken or refreshToken
    ["github", async () => (await import("../../open-sse/executors/github.js")).GithubExecutor, null, { apiKey: "k" }],
    // Cursor session refresh needs a session_rt_ refreshToken
    ["cursor", async () => (await import("../../open-sse/executors/cursor.js")).CursorExecutor, null, { accessToken: "t" }],
    ["google-ai-plan", async () => (await import("../../open-sse/executors/google-ai-plan.js")).GoogleAiPlanExecutor, null, { apiKey: "k" }],
    ["chatgpt", async () => (await import("../../open-sse/executors/chatgpt.js")).ChatGptExecutor, null, { apiKey: "k" }],
  ];

  it.each(cases)("%s returns false for non-refreshable credentials", async (_name, load, ctorArg, credentials) => {
    const Executor = await load();
    const ex = ctorArg ? new Executor(ctorArg) : new Executor();
    await expect(ex.refreshCredentials(credentials, null)).resolves.toBe(false);
  });
});
