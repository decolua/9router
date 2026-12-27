import { afterEach, expect, it, vi } from "vitest";
import { OllamaLocalExecutor } from "../../open-sse/executors/ollama-local.js";
import { handleEmbeddingsCore } from "../../open-sse/handlers/embeddingsCore.js";
import { ollamaBodyToOpenAI, ollamaToOpenAIResponse } from "../../open-sse/translator/response/ollama-to-openai.js";
import { ollamaGenerateToOpenAi, openAiToOllamaGenerate, openAiStreamToOllama } from "../../open-sse/services/ollamaServer.js";

afterEach(() => vi.unstubAllGlobals());

it("sends fill-in-the-middle to the native generate endpoint without changing other requests", () => {
  const ordinary = new OllamaLocalExecutor();
  const native = new OllamaLocalExecutor({ prompt: "prefix", suffix: "end", raw: true, model: "ignored" });
  expect(native.buildUrl("m", false)).toBe("http://localhost:11434/api/generate");
  expect(native.transformRequest("m", {}, false)).toEqual({ model: "m", prompt: "prefix", suffix: "end", raw: true, stream: false });
  expect(ordinary.buildUrl("m", false)).toBe("http://localhost:11434/api/chat");
  const result = ollamaBodyToOpenAI({ response: "middle", done: true, done_reason: "stop" });
  expect(openAiToOllamaGenerate(result, "m").response).toBe("middle");
  expect(ollamaToOpenAIResponse({ response: "mid", done: false }, {}).choices[0].delta.content).toBe("mid");
});

it("passes truncate=false and dimensions to native embed and preserves token usage", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ embeddings: [[0.1, 0.2]], prompt_eval_count: 7 })));
  const result = await handleEmbeddingsCore({
    modelInfo: { provider: "ollama-local", model: "e", ollamaEmbed: { truncate: false } },
    credentials: {}, body: { input: ["text"], dimensions: 2 },
  });
  const [url, init] = fetch.mock.calls[0];
  expect(url).toBe("http://localhost:11434/api/embed");
  expect(JSON.parse(init.body)).toEqual({ model: "e", input: ["text"], dimensions: 2, truncate: false });
  expect((await result.response.json()).data[0].embedding).toEqual([0.1, 0.2]);
  expect(result.usage.total_tokens).toBe(7);
});

it("preserves token probabilities for JSON and streamed responses", async () => {
  const probs = [{ token: "hi", logprob: -0.3 }];
  expect(ollamaGenerateToOpenAi({ prompt: "x", logprobs: true, top_logprobs: 2 })).toMatchObject({ logprobs: true, top_logprobs: 2 });
  const choice = { message: { content: "hi" }, logprobs: { content: probs } };
  expect(openAiToOllamaGenerate({ choices: [choice] }, "m").logprobs).toEqual(probs);
  const event = { choices: [{ ...choice, delta: choice.message }] };
  const wire = new Response("data: " + JSON.stringify(event) + "\n\ndata: [DONE]\n\n");
  const lines = (await openAiStreamToOllama(wire, "m", "generate").text()).trim().split("\n");
  expect(JSON.parse(lines[0]).logprobs).toEqual(probs);
});
