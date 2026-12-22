import { beforeEach, describe, expect, it, vi } from "vitest";
import { saveRequestDetail, saveRequestUsage } from "@/lib/usageDb.js";
import { handleForcedSSEToJson } from "../../open-sse/handlers/chatCore/sseToJsonHandler.js";
import { handleResponsesCore } from "../../open-sse/handlers/responsesHandler.js";
import { handleChatCore } from "../../open-sse/handlers/chatCore.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

vi.mock("@/lib/usageDb.js", () => ({
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));
vi.mock("../../open-sse/handlers/chatCore.js", () => ({ handleChatCore: vi.fn() }));

const output = [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "partial text" }] }];
const usage = { input_tokens: 2, output_tokens: 1, total_tokens: 3 };
const event = (type, data) => `event: ${type}\r\ndata: ${JSON.stringify(data)}\r\n\r\n`;
const failed = event("response.failed", { response: { error: { code: "server_error", message: "provider failed" } } });
const earlyEOF = event("response.output_item.done", { output_index: 0, item: output[0] }) + "data: [DONE]\r\n\r\n";

function upstream(sse) {
  return new Response(sse, { headers: { "Content-Type": "text/event-stream" } });
}

function run(sse, sourceFormat = FORMATS.OPENAI_RESPONSES, targetFormat = FORMATS.OPENAI_RESPONSES) {
  const ctx = {
    providerResponse: upstream(sse), provider: targetFormat === FORMATS.OPENAI ? "openai" : "codex",
    model: "test", sourceFormat, targetFormat, body: { messages: [] }, requestStartTime: Date.now(),
    trackDone: vi.fn(), onRequestSuccess: vi.fn(), appendLog: vi.fn(),
    reqLogger: { appendProviderChunk: vi.fn(), logConvertedResponse: vi.fn() },
  };
  return { ctx, result: handleForcedSSEToJson(ctx) };
}

beforeEach(() => vi.clearAllMocks());

describe("forced Responses SSE converted to JSON", () => {
  it("counts normal completion and preserves final output and usage", async () => {
    const { ctx, result } = run(event("response.completed", { response: { id: "resp_test", output, usage } }));
    const { response, success } = await result;
    expect(success).toBe(true);
    expect(await response.json()).toMatchObject({ id: "resp_test", status: "completed", output, usage });
    expect(ctx.onRequestSuccess).toHaveBeenCalledOnce();
    expect(ctx.appendLog).toHaveBeenCalledWith({ tokens: usage, status: "200 OK" });
    expect(saveRequestDetail).toHaveBeenCalledWith(expect.objectContaining({ status: "success" }));
    expect(ctx.trackDone).toHaveBeenCalledOnce();
  });

  it.each([
    ["max_output_tokens", FORMATS.OPENAI_RESPONSES, null],
    ["max_output_tokens", FORMATS.OPENAI, "length"],
    ["content_filter", FORMATS.OPENAI, "content_filter"],
    ["max_output_tokens", FORMATS.CLAUDE, "max_tokens"],
    ["max_output_tokens", FORMATS.GEMINI, "MAX_TOKENS"],
  ])("preserves %s incomplete result for %s without marking success", async (reason, format, finishReason) => {
    const details = { reason };
    const { ctx, result } = run(event("response.incomplete", { response: { output, usage, incomplete_details: details } }), format);
    const { response, success } = await result;
    expect(success).toBe(true); // a valid partial response, not a retryable transport error
    expect(response.status).toBe(200);
    const body = await response.json();
    if (format === FORMATS.OPENAI_RESPONSES) expect(body).toMatchObject({ status: "incomplete", output, usage, incomplete_details: details });
    if (format === FORMATS.OPENAI) expect(body.choices[0]).toMatchObject({ finish_reason: finishReason, message: { content: "partial text" } });
    if (format === FORMATS.CLAUDE) expect(body.stop_reason).toBe(finishReason);
    if (format === FORMATS.GEMINI) expect(body.response.candidates[0].finishReason).toBe(finishReason);
    expect(ctx.onRequestSuccess).not.toHaveBeenCalled();
    expect(ctx.appendLog).toHaveBeenCalledWith({ tokens: usage, status: "200 INCOMPLETE" });
    expect(saveRequestUsage).toHaveBeenCalledOnce();
    expect(saveRequestDetail).toHaveBeenCalledWith(expect.objectContaining({ status: "incomplete" }));
  });

  it.each([
    ["response.failed", failed, "provider failed", "failed"],
    ["no terminal event", earlyEOF, "before a terminal event", "missing_terminal"],
    ["legacy failed response.done", event("response.done", { response: { status: "failed", error: { message: "legacy failure" } } }), "legacy failure", "failed"],
    ["data-only error", 'data: {"type":"error","message":"stream error"}\n\n', "stream error", "failed"],
  ])("returns a routable error for %s", async (_name, sse, message, reason) => {
    const { ctx, result } = run(sse);
    const outcome = await result;
    expect(outcome).toMatchObject({ success: false, status: 502 });
    expect(outcome.response.status).toBe(502);
    const actualBody = await outcome.response.json();
    expect(actualBody.error.message).toContain(message);
    expect(ctx.reqLogger.appendProviderChunk.mock.calls.flat().join("")).toBe(sse);
    expect(ctx.reqLogger.logConvertedResponse).toHaveBeenCalledWith(actualBody);
    expect(ctx.onRequestSuccess).not.toHaveBeenCalled();
    expect(ctx.appendLog).toHaveBeenCalledWith({ status: "FAILED 502" });
    expect(saveRequestUsage).not.toHaveBeenCalled();
    expect(saveRequestDetail).toHaveBeenCalledWith(expect.objectContaining({ status: "error", response: { finish_reason: reason } }));
    expect(ctx.trackDone).toHaveBeenCalledOnce();
  });

  it("keeps the original status on the Chat Completions SSE error path", async () => {
    const { ctx, result } = run('data: {"error":{"status":503,"message":"unavailable"}}\n\n', FORMATS.OPENAI, FORMATS.OPENAI);
    expect(await result).toMatchObject({ success: false, status: 503 });
    expect(ctx.onRequestSuccess).not.toHaveBeenCalled();
  });

  it("also rejects terminal failure in the Responses endpoint fallback converter", async () => {
    handleChatCore.mockResolvedValueOnce({ success: true, response: upstream(failed) });
    const result = await handleResponsesCore({ body: { model: "test", input: "hello", stream: false } });
    expect(result).toMatchObject({ success: false, status: 502 });
    expect((await result.response.json()).error.message).toBe("provider failed");
  });
});
