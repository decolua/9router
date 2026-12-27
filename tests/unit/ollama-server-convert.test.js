import { describe, expect, it } from "vitest";

import {
  mapOllamaOptions,
  ollamaChatToOpenAi,
  ollamaEmbedToOpenAi,
  ollamaGenerateToOpenAi,
  openAiToOllamaChat,
  openAiToOllamaEmbed,
  openAiToOllamaEmbedding,
  openAiToOllamaGenerate,
  openAiStreamToOllama,
} from "../../open-sse/services/ollamaServer.js";

const COMPLETION = {
  choices: [{ message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 7, completion_tokens: 3 },
};

describe("ollamaChatToOpenAi", () => {
  it("streams by default because Ollama does", () => {
    expect(ollamaChatToOpenAi({ model: "m", messages: [] }).stream).toBe(true);
  });

  it("keeps stream false when the client asks for it", () => {
    expect(ollamaChatToOpenAi({ model: "m", messages: [], stream: false }).stream).toBe(false);
  });

  it("maps options to the OpenAI names and drops an unlimited num_predict", () => {
    expect(mapOllamaOptions({ temperature: 0.2, num_predict: 50, top_k: 5 })).toEqual({ temperature: 0.2, max_tokens: 50 });
    expect(mapOllamaOptions({ num_predict: -1 })).toEqual({});
  });

  it("turns images into image_url parts", () => {
    const { messages } = ollamaChatToOpenAi({ model: "m", messages: [{ role: "user", content: "see", images: ["AAAA"] }] });

    expect(messages[0].content[1].image_url.url).toBe("data:image/png;base64,AAAA");
  });

  it.each([
    ["/9j/4AAQ", "image/jpeg"],
    ["iVBORw0KGgoAAA", "image/png"],
    ["R0lGODlh", "image/gif"],
    ["UklGRiQA", "image/webp"],
  ])("labels the image %s as %s", (base64, mimeType) => {
    const { messages } = ollamaGenerateToOpenAi({ model: "m", prompt: "see", images: [base64] });

    expect(messages[0].content[1].image_url.url).toBe(`data:${mimeType};base64,${base64}`);
  });

  it("passes an image that is already a data URL through unchanged", () => {
    const { messages } = ollamaGenerateToOpenAi({ model: "m", prompt: "see", images: ["data:image/jpeg;base64,/9j/"] });

    expect(messages[0].content[1].image_url.url).toBe("data:image/jpeg;base64,/9j/");
  });

  it("serialises tool call arguments and maps a tool result", () => {
    const { messages } = ollamaChatToOpenAi({
      model: "m",
      messages: [
        { role: "assistant", content: "", tool_calls: [{ function: { name: "f", arguments: { a: 1 } } }] },
        { role: "tool", content: "ok", tool_name: "f" },
      ],
    });

    expect(messages[0].tool_calls[0].function.arguments).toBe('{"a":1}');
    expect(messages[1]).toMatchObject({ role: "tool", tool_call_id: messages[0].tool_calls[0].id });
  });

  it("links each tool result to the assistant call with the same name", () => {
    const { messages } = ollamaChatToOpenAi({
      model: "m",
      messages: [
        { role: "assistant", content: "", tool_calls: [{ function: { name: "a" } }, { function: { name: "b" } }] },
        { role: "tool", content: "rb", tool_name: "b" },
        { role: "tool", content: "ra", tool_name: "a" },
      ],
    });
    const [callA, callB] = messages[0].tool_calls;

    expect([messages[1].tool_call_id, messages[2].tool_call_id]).toEqual([callB.id, callA.id]);
  });

  it("gives tool calls of different turns different ids", () => {
    const call = { role: "assistant", content: "", tool_calls: [{ function: { name: "f" } }] };
    const { messages } = ollamaChatToOpenAi({
      model: "m",
      messages: [call, { role: "tool", content: "1", tool_name: "f" }, call, { role: "tool", content: "2", tool_name: "f" }],
    });

    expect(messages[2].tool_calls[0].id).not.toBe(messages[0].tool_calls[0].id);
    expect(messages[3].tool_call_id).toBe(messages[2].tool_calls[0].id);
  });

  it.each([
    ["json", { type: "json_object" }],
    [{ type: "object" }, { type: "json_schema", json_schema: { name: "response", schema: { type: "object" } } }],
  ])("maps format %j to response_format", (format, expected) => {
    expect(ollamaChatToOpenAi({ model: "m", messages: [], format }).response_format).toEqual(expected);
  });

  it("maps a think level to reasoning_effort", () => {
    expect(ollamaChatToOpenAi({ model: "m", messages: [], think: "max" }).reasoning_effort).toBe("high");
  });

  it.each([[true, "medium"], [false, "none"]])("maps think %s to reasoning_effort %s", (think, effort) => {
    expect(ollamaChatToOpenAi({ model: "m", messages: [], think }).reasoning_effort).toBe(effort);
  });
});

describe("ollamaGenerateToOpenAi", () => {
  it("builds a system and a user message from system and prompt", () => {
    const { messages } = ollamaGenerateToOpenAi({ model: "m", system: "be brief", prompt: "hello" });

    expect(messages).toEqual([{ role: "system", content: "be brief" }, { role: "user", content: "hello" }]);
  });
});

describe("OpenAI to Ollama responses", () => {
  it("converts a chat completion with usage counts", () => {
    const chat = openAiToOllamaChat(COMPLETION, "m");

    expect(chat).toMatchObject({ model: "m", done: true, done_reason: "stop", prompt_eval_count: 7, eval_count: 3 });
    expect(chat.message).toEqual({ role: "assistant", content: "hi" });
  });

  it("parses tool call arguments back into an object", () => {
    const chat = openAiToOllamaChat({
      choices: [{ message: { tool_calls: [{ function: { name: "f", arguments: '{"a":1}' } }] }, finish_reason: "tool_calls" }],
    }, "m");

    expect(chat.message.tool_calls[0].function.arguments).toEqual({ a: 1 });
  });

  it("reports length as the done reason", () => {
    expect(openAiToOllamaChat({ choices: [{ message: {}, finish_reason: "length" }] }, "m").done_reason).toBe("length");
  });

  it("puts the generate answer in response", () => {
    const generated = openAiToOllamaGenerate(COMPLETION, "m");

    expect(generated.response).toBe("hi");
    expect(generated).not.toHaveProperty("message");
  });
});

describe("embeddings", () => {
  it("accepts the legacy prompt field and text objects", () => {
    expect(ollamaEmbedToOpenAi({ model: "m", prompt: "a" }).input).toBe("a");
    expect(ollamaEmbedToOpenAi({ model: "m", input: ["a", { text: "b" }] }).input).toEqual(["a", "b"]);
  });

  it("orders vectors by index", () => {
    const response = { data: [{ index: 1, embedding: [2] }, { index: 0, embedding: [1] }], usage: { prompt_tokens: 4 } };

    expect(openAiToOllamaEmbed(response, "m")).toEqual({ model: "m", embeddings: [[1], [2]], prompt_eval_count: 4 });
    expect(openAiToOllamaEmbedding(response)).toEqual({ embedding: [1] });
  });
});

describe("openAiStreamToOllama", () => {
  function sse(chunks, { done = true } = {}) {
    const body = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + (done ? "data: [DONE]\n\n" : "");
    return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
  }

  async function lines(response, kind) {
    const text = await openAiStreamToOllama(response, "m", kind).text();
    return text.trim().split("\n").map((line) => JSON.parse(line));
  }

  const FINISHED = [
    { choices: [{ delta: { content: "a" } }] },
    { choices: [{ delta: {}, finish_reason: "stop" }] },
    { choices: [], usage: { prompt_tokens: 5, completion_tokens: 2 } },
  ];

  it("ends with exactly one done line", async () => {
    const result = await lines(sse(FINISHED), "chat");

    expect(result.filter((line) => line.done)).toHaveLength(1);
  });

  it("puts done_reason and the token counts on the done line", async () => {
    const result = await lines(sse(FINISHED), "chat");

    expect(result.at(-1)).toMatchObject({ done: true, done_reason: "stop", prompt_eval_count: 5, eval_count: 2 });
  });

  it("reports length when the model hit the token limit", async () => {
    const result = await lines(sse([{ choices: [{ delta: { content: "a" }, finish_reason: "length" }] }]), "chat");

    expect(result.at(-1).done_reason).toBe("length");
  });

  it("closes with one done line when the body ends after a finish_reason without [DONE]", async () => {
    const result = await lines(sse([{ choices: [{ delta: { content: "a" }, finish_reason: "stop" }] }], { done: false }), "chat");

    expect(result.filter((line) => line.done)).toHaveLength(1);
  });

  it("ends a truncated stream (no [DONE], no finish_reason) with an error and no done line", async () => {
    const result = await lines(sse([{ choices: [{ delta: { content: "a" } }] }], { done: false }), "chat");

    expect(result.at(-1)).toEqual({ error: "upstream stream ended before the model finished" });
    expect(result.some((line) => line.done)).toBe(false);
  });

  it("streams thinking deltas as message.thinking", async () => {
    const result = await lines(sse([{ choices: [{ delta: { reasoning_content: "hmm" } }] }]), "chat");

    expect(result[0].message).toMatchObject({ thinking: "hmm", content: "" });
  });

  it("sends assembled tool calls before the done line", async () => {
    const result = await lines(sse([
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "f", arguments: '{"a":' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "1}" } }] }, finish_reason: "tool_calls" }] },
    ]), "chat");

    expect(result.at(-2).message.tool_calls).toEqual([{ function: { name: "f", arguments: { a: 1 } } }]);
    expect(result.at(-1).done).toBe(true);
  });

  it("joins tool-call deltas that carry no index into one call", async () => {
    const result = await lines(sse([
      { choices: [{ delta: { tool_calls: [{ id: "c1", function: { name: "f", arguments: '{"a":' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ function: { arguments: "1}" } }] }, finish_reason: "tool_calls" }] },
    ]), "chat");

    expect(result.at(-2).message.tool_calls).toEqual([{ function: { name: "f", arguments: { a: 1 } } }]);
  });

  it("joins indexless deltas that repeat the call id and name into one call", async () => {
    const result = await lines(sse([
      { choices: [{ delta: { tool_calls: [{ id: "c1", function: { name: "f", arguments: '{"a":' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ id: "c1", function: { name: "f", arguments: "1}" } }] }, finish_reason: "tool_calls" }] },
    ]), "chat");

    expect(result.at(-2).message.tool_calls).toEqual([{ function: { name: "f", arguments: { a: 1 } } }]);
  });

  it("puts text and thinking at the top level for generate", async () => {
    const result = await lines(sse([{ choices: [{ delta: { content: "a", reasoning_content: "t" } }] }]), "generate");

    expect(result[0]).toMatchObject({ response: "a", thinking: "t", done: false });
    expect(result[0]).not.toHaveProperty("message");
  });

  it("ends with one error line and no done line on an error frame", async () => {
    const result = await lines(sse([{ choices: [{ delta: { content: "a" } }] }, { error: { message: "upstream timeout" } }]), "chat");

    expect(result.at(-1)).toEqual({ error: "upstream timeout" });
    expect(result.some((line) => line.done)).toBe(false);
  });

  it("adds created_at to every line", async () => {
    const result = await lines(sse(FINISHED), "generate");

    expect(result.every((line) => typeof line.created_at === "string")).toBe(true);
  });
});
