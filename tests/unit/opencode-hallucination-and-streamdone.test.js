import { describe, it, expect } from "vitest";
import "../translator/registerAll.js";
import { openaiToOpenAIResponsesRequest } from "../../open-sse/translator/request/openai-responses.js";
import { inspectAndWrapResponsesResponse } from "../../open-sse/executors/opencode.js";
import { createSSEStream } from "../../open-sse/utils/stream.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

describe("OpenCode & Responses stream fixes", () => {
  it("folds multiple system/developer messages into instructions", () => {
    const body = {
      model: "muse-spark-1.3-contributor-free",
      messages: [
        { role: "system", content: "Instruction part 1" },
        { role: "developer", content: "Instruction part 2" },
        { role: "user", content: "Hello" }
      ]
    };
    const req = openaiToOpenAIResponsesRequest("muse-spark-1.3-contributor-free", body, true);
    expect(req.instructions).toBe("Instruction part 1\n\nInstruction part 2");
    expect(req.input).toHaveLength(1);
    expect(req.input[0].role).toBe("user");
  });

  it("does not create empty text: '' messages for assistant tool_calls turns", () => {
    const body = {
      model: "muse-spark-1.3-contributor-free",
      messages: [
        { role: "user", content: "Run bash" },
        {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "call_abc",
              type: "function",
              function: { name: "bash", arguments: '{"command":"ls"}' }
            }
          ]
        },
        { role: "tool", tool_call_id: "call_abc", content: "file1\nfile2" }
      ]
    };
    const req = openaiToOpenAIResponsesRequest("muse-spark-1.3-contributor-free", body, true);
    const assistantMessages = req.input.filter(i => i.type === "message" && i.role === "assistant");
    expect(assistantMessages).toHaveLength(0);
    const functionCalls = req.input.filter(i => i.type === "function_call");
    expect(functionCalls).toHaveLength(1);
    expect(functionCalls[0].name).toBe("bash");
  });

  it("inspectAndWrapResponsesResponse catches hallucinated raw tool_calls and returns 503", async () => {
    const sseLines = [
      'event: response.output_item.added\n',
      'data: {"type":"response.output_item.added","item":{"id":"msg_1","type":"message","role":"assistant"}}\n\n',
      'event: response.output_text.delta\n',
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: '{"ol_calls:"read","arguments":{"filePath' })}\n\n`
    ];

    const stream = new ReadableStream({
      start(controller) {
        for (const line of sseLines) {
          controller.enqueue(new TextEncoder().encode(line));
        }
        controller.close();
      }
    });

    const mockResponse = new Response(stream, { status: 200 });
    const wrapped = await inspectAndWrapResponsesResponse(mockResponse, "muse-spark-1.3-contributor-free");
    expect(wrapped.status).toBe(503);
    const body = await wrapped.json();
    expect(body.error.message).toContain("hallucinated tool call");
  });

  it("createSSEStream sends data: [DONE] sentinel for OPENAI source format", async () => {
    const sseStream = createSSEStream({
      targetFormat: FORMATS.OPENAI_RESPONSES,
      sourceFormat: FORMATS.OPENAI,
      provider: "opencode",
      model: "muse-spark-1.3-contributor-free"
    });

    const writer = sseStream.writable.getWriter();
    const reader = sseStream.readable.getReader();
    const decoder = new TextDecoder();

    const inputChunk = [
      'event: response.output_item.added\n',
      'data: {"type":"response.output_item.added","item":{"id":"msg_1","type":"message","role":"assistant"}}\n\n',
      'event: response.output_text.delta\n',
      'data: {"type":"response.output_text.delta","delta":"hello"}\n\n',
      'event: response.completed\n',
      'data: {"type":"response.completed","response":{"status":"completed"}}\n\n'
    ].join("");

    const readPromise = (async () => {
      let output = "";
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        output += decoder.decode(value);
      }
      return output;
    })();

    await writer.write(new TextEncoder().encode(inputChunk));
    await writer.close();

    const output = await readPromise;

    expect(output).toContain("data: [DONE]\n\n");
    expect(output).toContain("hello");
  });
});
