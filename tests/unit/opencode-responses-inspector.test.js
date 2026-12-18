import { describe, it, expect } from "vitest";
import { inspectAndWrapResponsesResponse } from "open-sse/executors/opencode.js";

function createSseStream(chunks) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

function createDelayedStream(initialChunks, delayMs, lateChunks) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    async start(controller) {
      for (const chunk of initialChunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      await new Promise(r => setTimeout(r, delayMs));
      for (const chunk of lateChunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    }
  });
}

describe("OpenCode Responses Inspector & Fallback Guard", () => {
  it("converts initial 200 with response.failed error to 503 Service Unavailable", async () => {
    const sseBody = createSseStream([
      'event: response.created\ndata: {"type":"response.created","status":"in_progress"}\n\n',
      'event: response.in_progress\ndata: {"type":"response.in_progress"}\n\n',
      'event: response.failed\ndata: {"type":"response.failed","response":{"status":"failed","error":{"message":"The model failed to generate a response.","type":"server_error"}}}\n\n',
    ]);

    const fakeResponse = new Response(sseBody, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });

    const result = await inspectAndWrapResponsesResponse(fakeResponse, "muse-spark-1.3-contributor-free");
    expect(result.ok).toBe(false);
    expect(result.status).toBe(503);

    const body = await result.json();
    expect(body.error.message).toContain("The model failed to generate a response");
    expect(body.error.code).toBe(503);
  });

  it("converts timeout (>60s) before any content to 504 Gateway Timeout", async () => {
    // Stream emits response.created and then stalls for 150ms with timeoutMs set to 50ms
    const delayedBody = createDelayedStream(
      ['event: response.created\ndata: {"type":"response.created","status":"in_progress"}\n\n'],
      150,
      ['event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"too late"}\n\n']
    );

    const fakeResponse = new Response(delayedBody, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });

    const result = await inspectAndWrapResponsesResponse(fakeResponse, "muse-spark-1.3-contributor-free", null, 50);
    expect(result.ok).toBe(false);
    expect(result.status).toBe(504);

    const body = await result.json();
    expect(body.error.message).toContain("timed out waiting for response (>60s)");
    expect(body.error.code).toBe(504);
  });

  it("passes through valid response when content arrives", async () => {
    const sseBody = createSseStream([
      'event: response.created\ndata: {"type":"response.created","status":"in_progress"}\n\n',
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Hello world"}\n\n',
      'event: response.completed\ndata: {"type":"response.completed"}\n\n',
    ]);

    const fakeResponse = new Response(sseBody, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });

    const result = await inspectAndWrapResponsesResponse(fakeResponse, "muse-spark-1.3-contributor-free");
    expect(result.ok).toBe(true);
    expect(result.status).toBe(200);

    const text = await result.text();
    expect(text).toContain("response.created");
    expect(text).toContain("Hello world");
    expect(text).toContain("response.completed");
  });
});
