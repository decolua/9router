import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  handleChat: vi.fn(),
  handleEmbeddings: vi.fn(),
  listModelsForOllamaClient: vi.fn(),
  resolveOllamaModelName: vi.fn(),
}));

vi.mock("@/sse/handlers/chat.js", () => ({ handleChat: mocks.handleChat }));
vi.mock("@/sse/handlers/embeddings.js", () => ({ handleEmbeddings: mocks.handleEmbeddings }));
vi.mock("open-sse/translator/index.js", () => ({ initTranslators: vi.fn(async () => {}) }));
vi.mock("@/sse/services/ollamaModelCatalog.js", () => ({
  listModelsForOllamaClient: mocks.listModelsForOllamaClient,
  resolveOllamaModelName: mocks.resolveOllamaModelName,
}));

import {
  handleOllamaChat,
  handleOllamaEmbed,
  handleOllamaEmbedding,
  handleOllamaGenerate,
  ollamaUnsupported,
  ollamaUnsupportedHead,
} from "@/sse/handlers/ollamaServer.js";

function post(body) {
  return new Request("http://localhost:20128/api/chat", {
    method: "POST",
    headers: { Authorization: "Bearer k" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const COMPLETION = Response.json({
  choices: [{ message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 2, completion_tokens: 1 },
});

function sse(...chunks) {
  const lines = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(lines, { headers: { "Content-Type": "text/event-stream" } });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.handleChat.mockImplementation(async () => COMPLETION.clone());
  mocks.listModelsForOllamaClient.mockResolvedValue({ models: [{ id: "m" }] });
  mocks.resolveOllamaModelName.mockImplementation(async (_request, name) => ({ model: name }));
});

describe("POST /api/chat", () => {
  it("propagates client cancellation to the gateway request", async () => {
    const controller = new AbortController();
    const request = new Request(post({ model: "m", messages: [{ role: "user", content: "x" }], stream: false }), {
      signal: controller.signal,
    });
    await handleOllamaChat(request);
    const forwarded = mocks.handleChat.mock.calls[0][0];
    expect(forwarded.signal.aborted).toBe(false);
    controller.abort();
    expect(forwarded.signal.aborted).toBe(true);
  });

  it("answers one Ollama object when stream is false", async () => {
    const body = await (await handleOllamaChat(post({ model: "m", messages: [{ role: "user", content: "x" }], stream: false }))).json();

    expect(body).toMatchObject({ model: "m", done: true, message: { content: "hi" } });
  });

  it("sends the gateway a streaming request by default and returns NDJSON lines", async () => {
    mocks.handleChat.mockResolvedValue(sse({ choices: [{ delta: { content: "he" } }] }, { choices: [{ delta: {}, finish_reason: "stop" }] }));

    const response = await handleOllamaChat(post({ model: "m", messages: [{ role: "user", content: "x" }] }));
    const lines = (await response.text()).trim().split("\n").map((line) => JSON.parse(line));

    expect(JSON.parse(await mocks.handleChat.mock.calls[0][0].text()).stream).toBe(true);
    expect(lines[0].message.content).toBe("he");
    expect(lines.at(-1).done).toBe(true);
    expect(lines.filter((line) => line.done)).toHaveLength(1);
  });

  it("answers 500 in the Ollama error shape when the gateway throws", async () => {
    mocks.handleChat.mockRejectedValue(new Error("boom"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await handleOllamaChat(post({ model: "m", messages: [{ role: "user", content: "x" }] }));

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "internal error" });
  });

  it("drops the original body's content-encoding from the forwarded JSON request", async () => {
    const request = new Request("http://localhost:20128/api/chat", {
      method: "POST",
      headers: { Authorization: "Bearer k", "Content-Encoding": "identity" },
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "x" }], stream: false }),
    });

    await handleOllamaChat(request);

    expect(mocks.handleChat.mock.calls[0][0].headers.get("content-encoding")).toBeNull();
  });

  it("keeps the caller's credentials on the forwarded request", async () => {
    await handleOllamaChat(post({ model: "m", messages: [{ role: "user", content: "x" }], stream: false }));

    expect(mocks.handleChat.mock.calls[0][0].headers.get("authorization")).toBe("Bearer k");
  });

  it("answers an empty messages list with a load result and no upstream call", async () => {
    const body = await (await handleOllamaChat(post({ model: "m", messages: [] }))).json();

    expect(body.done_reason).toBe("load");
    expect(mocks.handleChat).not.toHaveBeenCalled();
  });

  it("answers 404 to a load request for a model the key cannot see", async () => {
    const response = await handleOllamaChat(post({ model: "unknown", messages: [] }));

    expect(response.status).toBe(404);
  });

  it("returns the key's denial to a load request in the Ollama error shape", async () => {
    mocks.listModelsForOllamaClient.mockResolvedValue({
      denied: Response.json({ type: "error", error: { message: "limit reached" } }, { status: 429 }),
    });

    const response = await handleOllamaChat(post({ model: "m", messages: [] }));

    expect([response.status, await response.json()]).toEqual([429, { error: "limit reached" }]);
  });

  it.each(["0", "0s", "0m"])("unloads on keep_alive %s", async (keepAlive) => {
    const body = await (await handleOllamaChat(post({ model: "m", messages: [], keep_alive: keepAlive }))).json();

    expect(body.done_reason).toBe("unload");
  });

  it("forwards the resolved model id for a name:latest", async () => {
    mocks.resolveOllamaModelName.mockResolvedValue({ model: "team-combo" });

    await handleOllamaChat(post({ model: "team-combo:latest", messages: [{ role: "user", content: "x" }], stream: false }));

    expect(JSON.parse(await mocks.handleChat.mock.calls[0][0].text()).model).toBe("team-combo");
  });

  it("keeps retry-after on a gateway error", async () => {
    mocks.handleChat.mockResolvedValue(Response.json(
      { error: { message: "limit reached" } },
      { status: 429, headers: { "retry-after": "60", "x-should-retry": "false" } },
    ));

    const response = await handleOllamaChat(post({ model: "m", messages: [{ role: "user", content: "x" }] }));

    expect([response.headers.get("retry-after"), response.headers.get("x-should-retry")]).toEqual(["60", "false"]);
  });

  it("answers 400 in the Ollama error shape when the model is missing", async () => {
    const response = await handleOllamaChat(post({ messages: [] }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "model is required" });
  });

  it("converts a gateway error into the Ollama error shape and keeps the status", async () => {
    mocks.handleChat.mockResolvedValue(Response.json({ error: { message: "no credentials" } }, { status: 401 }));

    const response = await handleOllamaChat(post({ model: "m", messages: [{ role: "user", content: "x" }] }));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "no credentials" });
  });
});

describe("POST /api/generate", () => {
  it("answers the text in response", async () => {
    const body = await (await handleOllamaGenerate(post({ model: "m", prompt: "x", stream: false }))).json();

    expect(body).toMatchObject({ response: "hi", done: true });
  });

  it("unloads on an empty prompt with keep_alive 0", async () => {
    const body = await (await handleOllamaGenerate(post({ model: "m", keep_alive: 0 }))).json();

    expect(body.done_reason).toBe("unload");
  });
});

describe("embeddings", () => {
  beforeEach(() => {
    mocks.handleEmbeddings.mockImplementation(async () => Response.json({ data: [{ index: 0, embedding: [0.1] }] }));
  });

  it("answers the embeddings list for /api/embed", async () => {
    const body = await (await handleOllamaEmbed(post({ model: "m", input: "a" }))).json();

    expect(body.embeddings).toEqual([[0.1]]);
  });

  it("answers one vector for the legacy /api/embeddings", async () => {
    const body = await (await handleOllamaEmbedding(post({ model: "m", prompt: "a" }))).json();

    expect(body).toEqual({ embedding: [0.1] });
  });

  it("answers 400 when there is no input", async () => {
    expect((await handleOllamaEmbed(post({ model: "m" }))).status).toBe(400);
  });
});

describe("management routes", () => {
  it("answer HEAD with a 501 and no body", async () => {
    const response = await ollamaUnsupportedHead("HEAD /api/blobs");

    expect([response.status, await response.text()]).toEqual([501, ""]);
  });

  it("answer 501 with an Ollama error", async () => {
    const response = ollamaUnsupported("POST /api/pull");

    expect(response.status).toBe(501);
    expect((await response.json()).error).toContain("does not store models");
  });
});

it("does not silently approximate suffix or raw on chat-only routes", async () => {
  for (const extra of [{ suffix: "end" }, { raw: true }]) {
    const res = await handleOllamaGenerate(post({ model: "m", prompt: "start", ...extra }));
    expect(res.status).toBe(400);
  }
  expect(mocks.handleChat).not.toHaveBeenCalled();
});

it("refuses unsupported no-truncation guarantees before billing the caller", async () => {
  expect((await handleOllamaEmbed(post({ model: "m", input: "x", truncate: false }))).status).toBe(400);
  expect(mocks.handleEmbeddings).not.toHaveBeenCalled();
});

it("forwards native settings only for explicit local requests", async () => {
  await handleOllamaGenerate(post({ model: "ollama-local/m", prompt: "x", suffix: "y", stream: false }));
  expect(mocks.handleChat.mock.calls[0][2]).toMatchObject({ suffix: "y", prompt: "x" });
  mocks.handleEmbeddings.mockResolvedValue(Response.json({ data: [{ embedding: [1] }] }));
  await handleOllamaEmbed(post({ model: "ollama-local/e", input: "x", truncate: false }));
  expect(mocks.handleEmbeddings.mock.calls[0][1]).toMatchObject({ truncate: false });
});
