// Regression: ollama.com streams with `application/x-ndjson` (native Ollama
// protocol). The non-SSE guard in streamingHandler.js blocks it as if it were
// an HTML error page, so every ollama streaming call fails with
// "upstream non-SSE: 200" even though the connection is healthy.
// Both tests drive the REAL streaming pipeline (see combo-empty-failover.test.js).
import { describe, it, expect, vi } from "vitest";

const LOG = { line: vi.fn(), errorLine: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

describe("ollama ndjson upstream through the streaming guard", async () => {
  const { createStreamController } = await import("../../open-sse/utils/streamHandler.js");
  const { handleStreamingResponse } = await import("../../open-sse/handlers/chatCore/streamingHandler.js");
  const { initTranslators } = await import("../../open-sse/translator/index.js");
  const { FORMATS } = await import("../../open-sse/translator/formats.js");
  await initTranslators();

  const MODEL = "deepseek-v4.1-flash:1017-cloud";
  const streamController = createStreamController({ log: LOG, provider: "ollama", model: MODEL });

  function ollamaNdjsonResponse(content) {
    const lines = [
      { model: MODEL, created_at: "2026-12-02T02:56:01Z", message: { role: "assistant", content: "" }, done: false },
      { model: MODEL, created_at: "2026-12-02T02:56:02Z", message: { role: "assistant", content }, done: false },
      { model: MODEL, created_at: "2026-12-02T02:56:03Z", message: { role: "assistant", content: "" }, done: true },
    ].map((o) => JSON.stringify(o)).join("\n") + "\n";
    return new Response(lines, { status: 200, headers: { "Content-Type": "application/x-ndjson" } });
  }

  function run(providerResponse, { provider = "ollama" } = {}) {
    return handleStreamingResponse({
      providerResponse,
      provider,
      model: MODEL,
      sourceFormat: FORMATS.CLAUDE,
      targetFormat: FORMATS.OLLAMA,
      body: { messages: [{ role: "user", content: "say OK" }] },
      stream: true,
      requestStartTime: Date.now(),
      connectionId: "conn",
      apiKey: "sk-x",
      streamController,
      reqTag: "ndjson-guard",
      log: LOG,
    });
  }

  it("200 application/x-ndjson from ollama is streamed and translated, not blocked", async () => {
    const res = await run(ollamaNdjsonResponse("OK"));
    expect(res.success).toBe(true);
    const out = await res.response.text();
    expect(out).toContain("OK");
    expect(out).toContain("content_block_delta"); // real Claude client frames
  });

  it("HTML 5xx page is still blocked for ollama like for every other provider", async () => {
    const res = await run(
      new Response("<html><title>Bad Gateway</title></html>", { status: 502, headers: { "Content-Type": "text/html" } }),
    );
    expect(res.success).toBe(false);
  });

  it("HTML error page stays blocked for non-ollama providers too", async () => {
    const res = await run(
      new Response("<html><title>Overloaded</title></html>", { status: 503, headers: { "Content-Type": "text/html" } }),
      { provider: "openai" },
    );
    expect(res.success).toBe(false);
  });
});
