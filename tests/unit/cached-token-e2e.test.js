// End-to-end: a cache-bearing request flows through canonicalizeUsage →
// saveRequestUsage → getUsageStats, proving cached tokens are persisted,
// aggregated, and cost is computed correctly (the bug this branch fixes).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { canonicalizeUsage } from "../../open-sse/utils/usageTracking.js";

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let db;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-cached-e2e-"));
  process.env.DATA_DIR = tempDir;
  vi.stubEnv("ENABLE_REQUEST_LOGS", "false");
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
});

afterAll(() => {
  // Windows holds the database and WAL files open until the adapter closes.
  global._dbAdapter?.instance?.close?.();
  delete global._dbAdapter;
  vi.unstubAllEnvs();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

async function expectStoredUsage(provider, endpoint, input, cached, written, output) {
  // Stream finalization queues the history write after the last event.
  await vi.waitFor(async () => {
    const history = await db.getUsageHistory({ provider });
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      endpoint,
      tokens: {
        prompt_tokens: input, cached_tokens: cached,
        cache_creation_input_tokens: written, completion_tokens: output,
      },
    });
  });

  const expected = { requests: 1, promptTokens: input, cachedTokens: cached, completionTokens: output };
  for (const period of ["24h", "7d"]) {
    const stats = await db.getUsageStats(period);
    expect(stats.byProvider[provider]).toMatchObject(expected);
    expect(Object.values(stats.byApiKey).find((row) => row.provider === provider)).toMatchObject(expected);
    expect(Object.values(stats.byEndpoint).find((row) => row.provider === provider && row.endpoint === endpoint)).toMatchObject(expected);
  }
}

describe("cached-token end-to-end (persist + aggregate + cost)", () => {
  it("Claude cache usage: canonical prompt is inclusive, cached persisted, cost correct", async () => {
    // Raw Claude usage (cache-EXCLUSIVE prompt): input 100, cache_read 200, cache_creation 30, output 50
    const canonical = canonicalizeUsage({
      prompt_tokens: 100,
      completion_tokens: 50,
      cache_read_input_tokens: 200,
      cache_creation_input_tokens: 30,
    });
    expect(canonical.prompt_tokens).toBe(330); // inclusive

    await db.saveRequestUsage({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      connectionId: "c-cache",
      tokens: canonical,
      endpoint: "/v1/messages",
      status: "ok",
    });

    const stats = await db.getUsageStats("24h");
    expect(stats.totalCachedTokens).toBe(200);
    expect(stats.totalPromptTokens).toBe(330);
    expect(stats.byProvider.anthropic.cachedTokens).toBe(200);

    // Cost: nonCached=330-200-30=100 @3 + cached 200 @0.30 + creation 30 @3.75 + output 50 @15
    const expected = (100 * 3 + 200 * 0.3 + 30 * 3.75 + 50 * 15) / 1_000_000;
    const hist = await db.getUsageHistory({ provider: "anthropic" });
    expect(hist.length).toBe(1);
    expect(hist[0].cost).toBeCloseTo(expected, 12);
    expect(hist[0].tokens.cached_tokens).toBe(200);
    expect(hist[0].tokens.cache_creation_input_tokens).toBe(30);
  });

  it("OpenAI cache usage: inclusive prompt passes through, cached counted once", async () => {
    const canonical = canonicalizeUsage({
      prompt_tokens: 1000,        // already includes cached
      completion_tokens: 200,
      cached_tokens: 600,
    });
    expect(canonical.prompt_tokens).toBe(1000);
    expect(canonical.cached_tokens).toBe(600);

    await db.saveRequestUsage({
      provider: "openai",
      model: "gpt-4o",
      connectionId: "c-oai",
      tokens: canonical,
      endpoint: "/v1/chat/completions",
      status: "ok",
    });

    const hist = await db.getUsageHistory({ provider: "openai" });
    expect(hist[0].tokens.prompt_tokens).toBe(1000);
    expect(hist[0].tokens.cached_tokens).toBe(600);
  });

  it("counts a translated Claude prompt once in history, live stats and daily summaries", { timeout: 20000 }, async () => {
    const { createSSEStream } = await import("../../open-sse/utils/stream.js");
    const { buildOnStreamComplete } = await import("../../open-sse/handlers/chatCore/streamingHandler.js");
    const { FORMATS } = await import("../../open-sse/translator/formats.js");
    const apiKey = "test-cache-key";
    const { onStreamComplete } = buildOnStreamComplete({
      provider: "claude", model: "claude-sonnet-4-6", apiKey, requestStartTime: Date.now(),
      body: {}, stream: true, clientRawRequest: { endpoint: "/v1/responses" },
    });
    const raw = [
      { type: "message_start", message: { id: "msg_test", usage: {
        input_tokens: 100, cache_read_input_tokens: 200, cache_creation_input_tokens: 30, output_tokens: 1,
      } } },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 50 } },
      { type: "message_stop" },
    ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
    const transform = createSSEStream({
      targetFormat: FORMATS.CLAUDE, sourceFormat: FORMATS.OPENAI_RESPONSES, onStreamComplete,
    });
    await new Response(new Response(raw).body.pipeThrough(transform)).text();

    await expectStoredUsage("claude", "/v1/responses", 330, 200, 30, 50);
  });

  it("retains Codex cache in live and daily API key totals after SSE to JSON", { timeout: 20000 }, async () => {
    const { handleForcedSSEToJson } = await import("../../open-sse/handlers/chatCore/sseToJsonHandler.js");
    const { FORMATS } = await import("../../open-sse/translator/formats.js");
    const apiKey = "test-codex-cache-key";
    const usage = {
      input_tokens: 25421, input_tokens_details: { cached_tokens: 24320 }, output_tokens: 5, total_tokens: 25426,
    };
    const raw = `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { usage } })}\n\n`;
    const result = await handleForcedSSEToJson({
      provider: "codex", model: "gpt-6.1-terra", apiKey, requestStartTime: Date.now(),
      body: {}, stream: false, clientRawRequest: { endpoint: "/v1/chat/completions" },
      providerResponse: new Response(raw, { headers: { "content-type": "text/event-stream" } }),
      targetFormat: FORMATS.OPENAI_RESPONSES, sourceFormat: FORMATS.OPENAI,
      appendLog: vi.fn(), trackDone: vi.fn(),
    });
    expect(result.success).toBe(true);
    await expectStoredUsage("codex", "/v1/chat/completions", 25421, 24320, 0, 5);
  });
});
