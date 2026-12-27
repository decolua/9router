import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  loadSpecText,
  parseYaml,
  validateAgainstSpec,
  validateValue,
} from "./helpers/ollamaOpenApi.js";

const mocks = vi.hoisted(() => ({
  handleChat: vi.fn(),
  handleEmbeddings: vi.fn(),
  buildModelsList: vi.fn(),
  getKeyAccessContext: vi.fn(),
  filterModelsListForKey: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({ getSettings: async () => ({}) }));
vi.mock("@/sse/handlers/chat.js", () => ({ handleChat: mocks.handleChat }));
vi.mock("@/sse/handlers/embeddings.js", () => ({ handleEmbeddings: mocks.handleEmbeddings }));
vi.mock("@/app/api/v1/models/route.js", () => ({ buildModelsList: mocks.buildModelsList }));
vi.mock("@/sse/services/keyAccess.js", () => ({
  getKeyAccessContext: mocks.getKeyAccessContext,
  filterModelsListForKey: mocks.filterModelsListForKey,
}));

import { POST as show } from "@/app/api/show/route.js";
import { POST as chat } from "@/app/api/chat/route.js";
import { POST as generate } from "@/app/api/generate/route.js";
import { POST as embed } from "@/app/api/embed/route.js";
import { GET as tags } from "@/app/api/tags/route.js";
import { GET as ps } from "@/app/api/ps/route.js";

const MODELS = [
  { id: "ollama/gpt-oss:120b", created: 1_700_000_000, context_length: 131072, capabilities: { tools: true, reasoning: true } },
  { id: "team-combo", owned_by: "combo" },
];

function post(route, body) {
  return new Request(`http://localhost:20128${route}`, { method: "POST", body: JSON.stringify(body) });
}

async function bodyOf(response) {
  return response.json();
}

const SPEC = parseYaml(loadSpecText());

beforeEach(() => {
  vi.clearAllMocks();
  mocks.buildModelsList.mockResolvedValue(MODELS);
  mocks.getKeyAccessContext.mockResolvedValue(null);
  mocks.filterModelsListForKey.mockImplementation(async (_ctx, list) => list);
  mocks.handleChat.mockImplementation(async () => Response.json({
    choices: [{ message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 5, completion_tokens: 2 },
  }));
  mocks.handleEmbeddings.mockImplementation(async () => Response.json({
    data: [{ index: 0, embedding: [0.1, 0.2] }],
    usage: { prompt_tokens: 3 },
  }));
});

describe("9router's Ollama responses match Ollama's published OpenAPI schemas", () => {
  it.each([
    ["GET", "/api/tags", () => tags(new Request("http://localhost:20128/api/tags"))],
    ["POST", "/api/show", () => show(post("/api/show", { model: "ollama/gpt-oss:120b" }))],
    ["POST", "/api/chat", () => chat(post("/api/chat", { model: "team-combo", messages: [{ role: "user", content: "x" }], stream: false }))],
    ["POST", "/api/generate", () => generate(post("/api/generate", { model: "team-combo", prompt: "x", stream: false }))],
    ["POST", "/api/embed", () => embed(post("/api/embed", { model: "team-combo", input: "x" }))],
    ["GET", "/api/ps", () => ps()],
  ])("%s %s", async (method, route, call) => {
    const body = await bodyOf(await call());

    expect(validateAgainstSpec(SPEC, method.toLowerCase(), route, body)).toEqual([]);
  });

  it("keeps the streamed chat lines valid ChatResponse objects", async () => {
    mocks.handleChat.mockImplementation(async () => new Response(
      'data: {"choices":[{"delta":{"content":"he"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { headers: { "Content-Type": "text/event-stream" } },
    ));

    const response = await chat(post("/api/chat", { model: "team-combo", messages: [{ role: "user", content: "x" }] }));
    const lines = (await response.text()).trim().split("\n").map((line) => JSON.parse(line));

    for (const line of lines) {
      expect(validateAgainstSpec(SPEC, "post", "/api/chat", line)).toEqual([]);
    }
  });

  it("keeps the streamed generate lines valid GenerateResponse objects", async () => {
    mocks.handleChat.mockImplementation(async () => new Response(
      'data: {"choices":[{"delta":{"content":"he"}}]}\n\ndata: [DONE]\n\n',
      { headers: { "Content-Type": "text/event-stream" } },
    ));

    const response = await generate(post("/api/generate", { model: "team-combo", prompt: "x" }));
    const lines = (await response.text()).trim().split("\n").map((line) => JSON.parse(line));

    for (const line of lines) {
      expect(validateAgainstSpec(SPEC, "post", "/api/generate", line)).toEqual([]);
    }
  });

  it("reports a body of the wrong type, so the check cannot pass vacuously", () => {
    expect(validateAgainstSpec(SPEC, "post", "/api/chat", "not an object")).toEqual([
      "$: expected object, got string",
    ]);
    expect(validateAgainstSpec(SPEC, "post", "/api/chat", [])).toEqual(["$: expected object, got array"]);
  });

  it("reports a route the spec does not define", () => {
    expect(validateAgainstSpec(SPEC, "get", "/api/nope", {})).toEqual([
      "no operation GET /api/nope in the spec",
    ]);
  });

  it("treats a field as valid when Ollama's schema does not require it", () => {
    // ChatResponse does not require message, so a closing line without it conforms.
    const body = { model: "team-combo", created_at: new Date().toISOString(), done: true, done_reason: "stop" };

    expect(validateAgainstSpec(SPEC, "post", "/api/chat", body)).toEqual([]);
  });

  it("rejects a created_at that is not a date-time, which Ollama's Go client cannot decode", () => {
    const line = { model: "m", created_at: "", message: { role: "assistant", content: "" }, done: true };

    expect(validateAgainstSpec(SPEC, "post", "/api/chat", line)).toEqual(['$.created_at: "" is not a date-time']);
  });

  it("parses a list that follows a blank or comment line as a list", () => {
    expect(parseYaml("a:\n  # c\n\n  - x\n")).toEqual({ a: ["x"] });
  });

  it("keeps a quoted comma inside one flow-list item", () => {
    expect(parseYaml('a: ["x, y", z]\n')).toEqual({ a: ["x, y", "z"] });
  });

  it("reads a block scalar as text, not as keys", () => {
    expect(parseYaml("a:\n  description: |\n    b: c\n  type: string\n")).toEqual({ a: { description: "b: c", type: "string" } });
  });

  it("enforces minimum, minItems and oneOf exactly-one", () => {
    expect(validateValue(SPEC, { type: "integer", minimum: 5 }, 1)).not.toEqual([]);
    expect(validateValue(SPEC, { type: "array", minItems: 1 }, [])).not.toEqual([]);
    expect(validateValue(SPEC, { oneOf: [{ type: "number" }, { type: "integer" }] }, 3)).not.toEqual([]);
  });

  it("accepts only RFC 3339 date-times", () => {
    expect(validateValue(SPEC, { type: "string", format: "date-time" }, "11/14/2023")).not.toEqual([]);
    expect(validateValue(SPEC, { type: "string", format: "date-time" }, "2025-08-14T15:49:43.634137516-07:00")).toEqual([]);
  });

  it("parses the spec's inline lists as lists", () => {
    const toolCall = SPEC.components.schemas.ToolCall.properties.function;

    expect(toolCall.required).toEqual(["name"]);
  });

  it("rejects a role outside the spec's enum, not just a non-substring", () => {
    const line = { model: "m", created_at: new Date().toISOString(), message: { role: "assist", content: "" }, done: false };

    expect(validateAgainstSpec(SPEC, "post", "/api/chat", line)).not.toEqual([]);
  });

  it("keeps a streamed tool-call line a valid ChatResponse", async () => {
    mocks.handleChat.mockImplementation(async () => new Response(
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"f","arguments":"{\\"a\\":1}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n',
      { headers: { "Content-Type": "text/event-stream" } },
    ));

    const response = await chat(post("/api/chat", { model: "team-combo", messages: [{ role: "user", content: "x" }] }));
    const lines = (await response.text()).trim().split("\n").map((line) => JSON.parse(line));

    expect(lines.some((line) => line.message?.tool_calls)).toBe(true);
    for (const line of lines) {
      expect(validateAgainstSpec(SPEC, "post", "/api/chat", line)).toEqual([]);
    }
  });
});
