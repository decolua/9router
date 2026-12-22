import { afterEach, describe, expect, it, vi } from "vitest";
import { BaseExecutor } from "../../open-sse/executors/base.js";
import { CodexExecutor } from "../../open-sse/executors/codex.js";
import { convertResponsesStreamToJson } from "../../open-sse/transformer/streamToJsonConverter.js";
import { handleForcedSSEToJson } from "../../open-sse/handlers/chatCore/sseToJsonHandler.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { handleComboChat } from "../../open-sse/services/combo.js";

vi.mock("@/lib/usageDb.js", () => ({
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));

const IDLE_MS = 120_000;
const encoder = new TextEncoder();
const created = 'event: response.created\ndata: {"response":{"id":"resp_test"}}\n\n';
const done = 'event: response.completed\ndata: {"response":{"usage":{"input_tokens":2,"output_tokens":1,"total_tokens":3}}}\n\n';

function upstream() {
  let controller;
  const cancel = vi.fn();
  const body = new ReadableStream({ start(value) { controller = value; }, cancel });
  return {
    body, cancel,
    send: (event) => controller.enqueue(encoder.encode(event)),
    close: () => controller.close(),
    response: new Response(body, { headers: { "content-type": "text/event-stream" } }),
  };
}

function jsonContext(stream, success = vi.fn()) {
  return {
    provider: "codex", model: "test", providerResponse: stream.response,
    sourceFormat: FORMATS.OPENAI, targetFormat: FORMATS.OPENAI_RESPONSES,
    body: { messages: [] }, onRequestSuccess: success, trackDone: vi.fn(), appendLog: vi.fn(),
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("non-streaming Responses idle timeout", () => {
  it("returns a routable timeout and cancels when the buffered Responses body stalls", async () => {
    vi.useFakeTimers();
    const stream = upstream();
    const success = vi.fn();
    stream.send(created);
    stream.cancel.mockImplementation(() => new Promise(() => {}));
    const pending = handleForcedSSEToJson(jsonContext(stream, success));

    await vi.advanceTimersByTimeAsync(IDLE_MS);
    if (!stream.cancel.mock.calls.length) stream.close();
    const result = await pending;
    expect(result).toMatchObject({ success: false, status: 504 });
    expect(result.response.status).toBe(504);
    expect(stream.cancel).toHaveBeenCalledOnce();
    expect(stream.body.locked).toBe(false);
    expect(success).not.toHaveBeenCalled();
  });

  it("returns a timeout before Codex bootstrap produces output", async () => {
    vi.useFakeTimers();
    const stream = upstream();
    stream.send(created);
    const execute = vi.spyOn(BaseExecutor.prototype, "execute").mockResolvedValue({ response: stream.response });
    const pending = new CodexExecutor().execute({ body: {}, stream: true, clientRequestedStreaming: false });

    await vi.advanceTimersByTimeAsync(IDLE_MS);
    if (!stream.cancel.mock.calls.length) stream.close();
    expect((await pending).response.status).toBe(504);
    expect(execute).toHaveBeenCalledOnce();
    expect(stream.cancel).toHaveBeenCalledOnce();
    expect(stream.body.locked).toBe(false);
  });

  it("starts a fresh idle window on each chunk and clears the timer on EOF", async () => {
    vi.useFakeTimers();
    const stream = upstream();
    const pending = convertResponsesStreamToJson(stream.body);
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
    stream.send(created);
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
    stream.send(done);
    stream.close();

    expect(await pending).toMatchObject({ id: "resp_test", status: "completed", usage: { total_tokens: 3 } });
    expect(stream.cancel).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("tries the next combo member when conversion times out", async () => {
    vi.useFakeTimers();
    const stream = upstream();
    const backup = Response.json({ choices: [{ message: { content: "backup" } }] });
    const handleSingleModel = vi.fn(async (_body, model) => model === "cx/test"
      ? (await handleForcedSSEToJson(jsonContext(stream))).response
      : backup);

    const pending = handleComboChat({
      body: { stream: false, messages: [{ role: "user", content: "hello" }] },
      models: ["cx/test", "openai/backup"], handleSingleModel, comboStrategy: "fallback",
      log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
    });
    await vi.runAllTimersAsync();
    expect(await pending).toBe(backup);
    expect(handleSingleModel.mock.calls.map(([, model]) => model)).toEqual(["cx/test", "openai/backup"]);
  });
});
