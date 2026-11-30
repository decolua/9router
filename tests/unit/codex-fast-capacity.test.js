import { describe, expect, it, vi } from "vitest";
import { BaseExecutor } from "../../open-sse/executors/base.js";
import { CodexExecutor } from "../../open-sse/executors/codex.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

function streamFromText(text) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(text));
      controller.close();
    },
  });
}

describe("Codex fast tier and capacity handling", () => {
  const nativeArgs = { body: { input: "hi" }, stream: true, clientRequestedStreaming: true, sourceFormat: FORMATS.OPENAI_RESPONSES };
  const created = 'event: response.created\ndata: {"type":"response.created"}\n\n';
  const overload = 'event: error\ndata: {"type":"error","code":"server_is_overloaded","message":"Try again"}\n\n';

  it("releases the creation event before the next upstream event", async () => {
    const encoder = new TextEncoder();
    let upstream;
    const stream = new ReadableStream({ start: (controller) => { upstream = controller; } });
    upstream.enqueue(encoder.encode(created));
    const base = vi.spyOn(BaseExecutor.prototype, "execute").mockResolvedValueOnce({ response: new Response(stream) });
    const executor = new CodexExecutor();
    executor.config = { ...executor.config, retry: { 503: { attempts: 0, delayMs: 0 } } };
    let result;
    const pending = executor.execute(nativeArgs).then((value) => { result = value; });
    try {
      await vi.waitFor(() => expect(result?.response.status).toBe(200), { timeout: 300 });
      const reader = result.response.body.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe(created);
      upstream.enqueue(encoder.encode(overload));
      upstream.close();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe(overload);
      expect((await reader.read()).done).toBe(true);
      expect(base).toHaveBeenCalledTimes(1);
    } finally {
      try { upstream.close(); } catch { /* already closed */ }
      await pending;
      base.mockRestore();
    }
  });

  it("returns a startup overload after one attempt so the router can fail over", async () => {
    const base = vi.spyOn(BaseExecutor.prototype, "execute")
      .mockResolvedValueOnce({ response: new Response(streamFromText(overload)) })
      .mockResolvedValueOnce({ response: new Response(streamFromText(created)) });
    const executor = new CodexExecutor();
    executor.config = { ...executor.config, retry: { 503: { attempts: 1, delayMs: 0 } } };
    try {
      const { response } = await executor.execute(nativeArgs);
      expect(response.status).toBe(503);
      expect((await response.json()).error.message).toBe("Try again");
      expect(base).toHaveBeenCalledTimes(1);
    } finally {
      base.mockRestore();
    }
  });

  it("keeps the creation event ahead of an error in the same transport chunk", async () => {
    const executor = new CodexExecutor();
    const peek = await executor._peekSseTransientError(new Response(streamFromText(created + overload)), true);
    expect(peek.matched).toBeNull();
    await expect(new Response(peek.replacementBody).text()).resolves.toBe(created + overload);
  });

  it("ignores a keepalive and recognizes a split CRLF startup error", async () => {
    const encoder = new TextEncoder();
    const response = new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(': keepalive\r\n\r\nevent: response.failed\r\ndata: {"response":{"error":{"code":"service_unavailable'));
        controller.enqueue(encoder.encode('_error","message":"Unavailable"}}}\r\n\r\n'));
        controller.close();
      },
    }));
    const peek = await new CodexExecutor()._peekSseTransientError(response, true);
    expect(peek.matched).toBe("service_unavailable_error");
    expect(peek.message).toBe("Unavailable");
  });

  it("maps Codex fast tier to priority and max reasoning to xhigh", () => {
    const executor = new CodexExecutor();
    const body = executor.transformRequest("gpt-reserve", {
      model: "gpt-reserve",
      input: "hi",
      reasoning_effort: "max",
      service_tier: "fast",
    }, true, {});

    expect(body.service_tier).toBe("priority");
    expect(body.reasoning.effort).toBe("xhigh");
  });

  it("uses ChatGPT workspace header fallback", () => {
    const executor = new CodexExecutor();
    const headers = executor.buildHeaders({
      accessToken: "token",
      connectionId: "conn_1",
      providerSpecificData: { chatgptAccountId: "acct_1" },
    });

    expect(headers["ChatGPT-Account-ID"]).toBe("acct_1");
  });

  it("classifies 200-SSE model capacity as account fallback", async () => {
    const executor = new CodexExecutor();
    const response = new Response(streamFromText([
      "event: error",
      'data: {"error":{"message":"Selected model is at capacity. Please try a different model."}}',
      "",
    ].join("\n")), {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });

    const peek = await executor._peekSseTransientError(response);
    expect(peek.accountFallback).toBe(true);
    expect(peek.message).toBe("Selected model is at capacity. Please try a different model.");
  });

  it("reassembles normal SSE after peeking", async () => {
    const executor = new CodexExecutor();
    const text = [
      "event: response.output_text.delta",
      'data: {"type":"response.output_text.delta","delta":"OK"}',
      "",
    ].join("\n");
    const response = new Response(streamFromText(text), {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });

    const peek = await executor._peekSseTransientError(response);
    expect(peek.matched).toBeNull();
    await expect(new Response(peek.replacementBody).text()).resolves.toBe(text);
  });
});

describe("Codex reasoning normalization", () => {
  it.each([
    ["gpt-5.6-sol", "max", "max"],
    ["gpt-5.6-sol", "ultra", "ultra"],
    ["gpt-5.6-terra", "max", "max"],
    ["gpt-5.6-terra", "ultra", "ultra"],
    ["gpt-5.6-luna", "max", "max"],
    ["gpt-5.6-luna", "ultra", "max"],
  ])("normalizes %s effort %s to %s", (model, effort, expected) => {
    const body = new CodexExecutor().transformRequest(model, {
      model,
      input: "hi",
      reasoning: { effort },
    }, true, {});

    expect(body.reasoning.effort).toBe(expected);
  });

  it("resolves review models before applying the reasoning matrix", () => {
    const body = new CodexExecutor().transformRequest("gpt-5.6-terra-review", {
      model: "gpt-5.6-terra-review",
      input: "hi",
      reasoning_effort: "ultra",
    }, true, {});

    expect(body.model).toBe("gpt-5.6-terra");
    expect(body.reasoning.effort).toBe("ultra");
  });
});
