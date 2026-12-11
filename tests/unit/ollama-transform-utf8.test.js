// Regression: the Ollama-compatibility endpoint (/api/v1/api/chat) rebuilds a
// TextDecoder for every upstream network chunk, so any multi-byte UTF-8
// character that straddles a chunk boundary is decoded as U+FFFD and the client
// receives mangled text (CJK answers and emoji are the common victims).
import { describe, expect, it } from "vitest";

import { transformToOllama } from "../../open-sse/utils/ollamaTransform.js";

const encoder = new TextEncoder();

function chunkedResponse(chunks) {
  return new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  }), { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

async function readAll(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

function contentOf(ndjson) {
  return ndjson
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .map((frame) => frame.message?.content || "")
    .join("");
}

describe("transformToOllama: multi-byte characters split across chunks", () => {
  it("keeps a CJK character that straddles the chunk boundary intact", async () => {
    const payload = `data: ${JSON.stringify({ choices: [{ delta: { content: "\u4f60\u597d\u4e16\u754c" } }] })}\n`
      + "data: [DONE]\n";
    const bytes = encoder.encode(payload);
    // Split inside the first character: \u4f60 is E4 BD A0.
    const cut = bytes.indexOf(0xe4) + 1;
    expect(bytes[cut - 1]).toBe(0xe4);

    const out = await readAll(transformToOllama(
      chunkedResponse([bytes.slice(0, cut), bytes.slice(cut)]),
      "llama3.2",
    ));

    expect(contentOf(out)).toBe("\u4f60\u597d\u4e16\u754c");
  });

  it("keeps an emoji that straddles the chunk boundary intact", async () => {
    const payload = `data: ${JSON.stringify({ choices: [{ delta: { content: "\ud83d\ude80 go" } }] })}\n`
      + "data: [DONE]\n";
    const bytes = encoder.encode(payload);
    // Split between the surrogate halves: \ud83d\ude80 is F0 9F 9A 80.
    const cut = bytes.indexOf(0xf0) + 2;
    expect(bytes[cut - 2]).toBe(0xf0);

    const out = await readAll(transformToOllama(
      chunkedResponse([bytes.slice(0, cut), bytes.slice(cut)]),
      "llama3.2",
    ));

    expect(contentOf(out)).toBe("\ud83d\ude80 go");
  });
});
