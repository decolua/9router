import { describe, expect, it, vi } from "vitest";
import { handleStreamingResponse } from "../../open-sse/handlers/chatCore/streamingHandler.js";

vi.mock("@/lib/usageDb.js", () => ({
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));

describe("streaming response rejection", () => {
  it.each([
    [200, "<html><title>Origin unavailable</title></html>", 502, "Origin unavailable"],
    [200, "", 502, "Upstream returned non-SSE response (text/html)"],
    [503, "<b>Origin unavailable</b>", 503, "Origin unavailable"],
  ])("turns upstream %i with body %j into a structured %i", async (upstreamStatus, html, status, diagnostic) => {
    const onRequestSuccess = vi.fn();
    const handleError = vi.fn();
    const log = { errorLine: vi.fn() };
    const result = await handleStreamingResponse({
      providerResponse: new Response(html, {
        status: upstreamStatus,
        headers: { "Content-Type": "text/html", "Retry-After": "20" },
      }),
      provider: "ollama",
      model: "test-model",
      onRequestSuccess,
      streamController: { handleError },
      log,
    });

    const message = `[${status}]: ${diagnostic}`;
    expect(result).toMatchObject({ success: false, status, error: message });
    expect(result.response.status).toBe(status);
    expect(result.response.headers.get("Retry-After")).toBe("20");
    expect(await result.response.json()).toMatchObject({ error: { message } });
    expect(log.errorLine).toHaveBeenCalledWith(undefined, expect.any(String), expect.stringContaining(diagnostic));
    expect(handleError).toHaveBeenCalledOnce();
    expect(onRequestSuccess).not.toHaveBeenCalled();
  });
});
