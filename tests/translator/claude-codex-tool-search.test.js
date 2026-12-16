import "./registerAll.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { translateRequest } from "../../open-sse/translator/index.js";
import * as transport from "../../open-sse/utils/proxyFetch.js";
import { CodexExecutor } from "../../open-sse/executors/codex.js";
import { createSSEStream } from "../../open-sse/utils/stream.js";
import { handleForcedSSEToJson } from "../../open-sse/handlers/chatCore/sseToJsonHandler.js";

vi.mock("@/lib/usageDb.js", () => ({
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));

const model = "gpt-6.3-astra";
const search = { type: "tool_search_tool_bm25_20251119", name: "tool_search_tool_bm25" };
const localSearch = { name: "ToolSearch", input_schema: { type: "object" } };
const lookup = {
  name: "mcp__crm__lookup", description: "Find a customer", defer_loading: true,
  input_schema: { type: "object", properties: { id: { type: "number" } } },
};
const other = { ...lookup, name: "mcp__crm__remove", description: "Remove a customer" };
const user = { role: "user", content: "Find customer 42" };
const ref = { type: "tool_reference", tool_name: lookup.name };
const tools = [{ name: "Read" }, search, lookup, other];
const body = { tools, messages: [user], metadata: { user_id: JSON.stringify({ session_id: "fixture" }) } };
const context = { provider: "codex", sourceFormat: "claude", targetFormat: "openai-responses", model, body };

function translate(request = body, provider = "codex") {
  return translateRequest("claude", "openai-responses", model, structuredClone(request), true, {}, provider);
}

function wire(request = body) {
  const executor = new CodexExecutor();
  const result = executor.transformRequest(model, translate(request), true, {});
  expect(executor.buildHeaders({}, true, null, model, result)).not.toHaveProperty("x-openai-internal-codex-responses-lite");
  return JSON.parse(JSON.stringify(result));
}

const call = { type: "tool_search_call", execution: "server", call_id: null, status: "completed", arguments: { paths: [lookup.name] } };
const output = { type: "tool_search_output", execution: "server", call_id: null, status: "completed", tools: [
  { type: "function", name: lookup.name, description: lookup.description, parameters: lookup.input_schema, defer_loading: true },
] };
const fn = { type: "function_call", name: lookup.name, call_id: "call_42", id: "fc_1", arguments: '{"id":42}' };
const event = (type, fields) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
function response(items) {
  const raw = event("response.created", { response: { id: "resp_test" } })
    + items.map((item, output_index) =>
      event("response.output_item.added", { item: { ...item, arguments: "" }, output_index })
      + event("response.output_item.done", { item, output_index })).join("")
    + event("response.completed", { response: { output: items, usage: { input_tokens: 31, output_tokens: 9 } } });
  return new Response(raw, { headers: { "content-type": "text/event-stream" } });
}

async function json(providerResponse) {
  const result = await handleForcedSSEToJson({
    ...context, providerResponse, requestStartTime: Date.now(), trackDone: vi.fn(), appendLog: vi.fn(),
  });
  return result.response.json();
}

async function stream(providerResponse) {
  const text = await new Response(providerResponse.body.pipeThrough(createSSEStream(context))).text();
  return text.split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)));
}

describe("Claude deferred tools on Codex", () => {
  it("preserves the catalog on regular Responses for both Astra models", () => {
    const first = wire();
    expect(first.tools).toEqual([
      expect.objectContaining({ type: "function", name: "Read" }),
      output.tools[0], expect.objectContaining({ name: other.name, defer_loading: true }),
      { type: "tool_search" },
    ]);
    expect(wire({ ...body, tools: [tools[0], other, search, lookup] }).tools).toEqual(first.tools);
    expect(first.tools[0]).not.toHaveProperty("defer_loading");
    const second = new CodexExecutor().transformRequest("gpt-6.2-astra", {
      ...translate({ ...body, tools: [localSearch, ...tools] }), model: "gpt-6.2-astra",
    }, true, {});
    expect(second.tools).toEqual(first.tools);
    expect(first.store).toBe(false);
  });

  it("leaves other providers and ordinary requests on their previous path", () => {
    const ordinary = translate({ ...body, tools: [localSearch, { name: "Read" }] });
    expect(ordinary.tools.map(t => t.name)).toEqual(["ToolSearch", "Read"]);
    const otherProvider = translate(body, "openai");
    expect(otherProvider.tools.every(t => t.type === "function" && !t.defer_loading)).toBe(true);
    expect(otherProvider.tools[1].name).toBe(search.name);
  });

  it("round-trips search and function items through Claude JSON without stored IDs or prefix churn", async () => {
    const reply = await json(response([{ ...call, id: "ts_01" }, { ...output, id: "tso_01" }, fn]));
    expect(reply.stop_reason).toBe("tool_use");
    const id = reply.content[0].id;
    expect(id).toMatch(/^srvtoolu_/);
    expect(reply.content).toEqual([
      { type: "server_tool_use", name: search.name, id, input: { query: lookup.name } },
      { type: "tool_search_tool_result", tool_use_id: id, content: {
        type: "tool_search_tool_search_result", tool_references: [ref],
      } },
      { type: "tool_use", id: fn.call_id, name: fn.name, input: { id: 42 } },
    ]);
    const next = wire({ ...body, messages: [user, reply, {
      role: "user", content: [{ type: "tool_result", tool_use_id: fn.call_id, content: "found" }],
    }] });
    const first = wire();
    expect(next.prompt_cache_key).toBe(first.prompt_cache_key);
    expect(next.tools).toEqual(first.tools);
    expect(next.input).toEqual([...first.input, call, output,
      { type: fn.type, name: fn.name, call_id: fn.call_id, arguments: fn.arguments },
      { type: "function_call_output", call_id: fn.call_id, output: "found" },
    ]);
  });

  it("emits complete Claude SSE blocks once with contiguous indices and a single terminal", async () => {
    const events = await stream(response([call, output, fn]));
    expect(events[0].type).toBe("message_start");
    const starts = events.filter(e => e.type === "content_block_start");
    expect(starts.map(e => e.content_block.type)).toEqual(["server_tool_use", "tool_search_tool_result", "tool_use"]);
    expect(starts.map(e => e.index)).toEqual([0, 1, 2]);
    expect(events.filter(e => e.type === "content_block_stop").map(e => e.index)).toEqual([0, 1, 2]);
    expect(starts[1].content_block.tool_use_id).toBe(starts[0].content_block.id);
    expect(starts[1].content_block.content.tool_references).toEqual([ref]);
    expect(events.filter(e => e.delta?.partial_json).map(e => JSON.parse(e.delta.partial_json)))
      .toEqual([{ query: lookup.name }, { id: 42 }]);
    expect(events.at(-2).delta.stop_reason).toBe("tool_use");
    expect(events.filter(e => e.type === "message_stop")).toHaveLength(1);
    const searchOnly = await stream(response([call, output]));
    expect(searchOnly.at(-2).delta.stop_reason).toBe("end_turn");
  });

  it("pairs parallel results across searches and removes orphan IDs after compaction", () => {
    const result = wire({ ...body, messages: [user,
      { role: "assistant", content: [
        { type: "tool_use", name: "Read", id: "read", input: {} },
        { type: "tool_use", name: "ToolSearch", id: "find", input: {} },
      ] },
      { role: "user", content: [
        { type: "tool_result", tool_use_id: "find", content: [ref] },
        { type: "tool_result", tool_use_id: "read", content: "file" },
        { type: "tool_result", tool_use_id: "orphan", content: "old" },
      ] },
      { role: "assistant", content: [{ type: "tool_use", name: "Read", id: "unfinished", input: {} }] },
    ] });
    expect(result.input.filter(i => i.call_id)).toEqual([
      { type: "function_call", call_id: "read", name: "Read", arguments: "{}" },
      { type: "function_call_output", call_id: "read", output: "file" },
    ]);
    expect(result.input).toContainEqual(output);
  });

  it("restores a previously called function after the original reference was compacted", () => {
    const result = wire({ ...body, messages: [user,
      { role: "assistant", content: [{ type: "tool_use", name: lookup.name, id: "find", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "find", content: "found" }] },
    ] });
    expect(result.input.slice(1, 3)).toEqual([call, output]);
    expect(result.input.slice(3).map(i => i.call_id)).toEqual(["find", "find"]);
  });

  it("accepts CC ToolSearch results and ignores missing or injected definitions", () => {
    const messages = [user,
      { role: "assistant", content: [{ type: "tool_use", name: "ToolSearch", id: "cc", input: { query: "crm" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "cc", content: [
        ref, ref, { type: "tool_reference", tool_name: "gone", parameters: {} },
      ] }, { type: "text", text: "Continue" }] },
    ];
    const replay = wire({ ...body, messages, tools: [localSearch, lookup, other] });
    expect(replay.input.slice(1, 3)).toEqual([call, output]);
    expect(replay.input[3].content[0].text).toBe("Continue");
    const partial = [{ name: "DeferredToolPlaceholder", defer_loading: true }, localSearch];
    const first = wire({ ...body, tools: partial });
    const later = wire({ ...body, messages, tools: [...partial, lookup] });
    expect(first.tools.map(t => t.name)).toEqual(["ToolSearch"]);
    expect(later.tools).toEqual(first.tools);
    expect(later.input.map(i => i.type)).toEqual(["message", "function_call", "function_call_output", "additional_tools", "message"]);
    expect(later.input[3].tools[0]).toMatchObject({ name: lookup.name, parameters: lookup.input_schema });
    expect(later.input[3].tools[0]).not.toHaveProperty("defer_loading");
  });
});

describe("proxy-executed Codex search", () => {
  afterEach(() => vi.restoreAllMocks());

  function execute(request = translate()) {
    return new CodexExecutor().execute({ model, body: request, stream: true, credentials: { connectionId: "fixture" } });
  }

  const clientCall = { ...call, execution: "client", id: "ts_server", call_id: "call_client", arguments: { query: "Find customer" } };

  it.each([400, 422, 200])("handles search rejection (%s) inside the proxy", async status => {
    const error = { message: "Unsupported parameter: tools[2].defer_loading" };
    const rejected = status === 200
      ? new Response(event("response.failed", { response: { error } }), { headers: { "Content-Type": "text/event-stream" } })
      : Response.json({ error }, { status });
    const fetch = vi.spyOn(transport, "proxyAwareFetch").mockResolvedValueOnce(rejected)
      .mockResolvedValueOnce(response([clientCall])).mockResolvedValueOnce(response([fn]));
    const result = await execute();
    expect(result.response.status).toBe(200);
    if (status === 422) {
      const reply = await json(result.response);
      expect(reply.content.map(b => b.type)).toEqual(["server_tool_use", "tool_search_tool_result", "tool_use"]);
      expect(reply.usage).toEqual({ input_tokens: 62, output_tokens: 18 });
    } else {
      const events = await stream(result.response);
      expect(events.filter(e => e.type === "message_stop")).toHaveLength(1);
      expect(events.filter(e => e.content_block).map(e => e.content_block.type))
        .toEqual(["server_tool_use", "tool_search_tool_result", "tool_use"]);
      expect(events.at(-2).delta.stop_reason).toBe("tool_use");
    }
    const requests = fetch.mock.calls.map(([, init]) => JSON.parse(init.body));
    expect(requests).toHaveLength(3);
    const [hosted, client, next] = requests;
    expect(hosted.tools.at(-1)).toEqual({ type: "tool_search" });
    expect(client.tools).toEqual([
      expect.objectContaining({ name: "Read" }),
      expect.objectContaining({ type: "tool_search", execution: "client" }),
    ]);
    expect(client.parallel_tool_calls).toBe(false);
    expect(next.tools).toEqual(client.tools);
    expect(next.prompt_cache_key).toBe(hosted.prompt_cache_key);
    expect(next.store).toBe(false);
    expect(next.input.at(-2)).not.toHaveProperty("id");
    expect(next.input.at(-2).call_id).toBe("call_client");
    expect(next.input.at(-1)).toMatchObject({
      type: "tool_search_output", call_id: "call_client", execution: "client",
      tools: [{ name: lookup.name, parameters: lookup.input_schema }],
    });
  });

  it("pairs replayed calls and preserves only loaded definitions after switching modes", async () => {
    const reply = await json(response([call, output]));
    const fetch = vi.spyOn(transport, "proxyAwareFetch")
      .mockResolvedValueOnce(new Response("Hosted tool search is unsupported", { status: 400 }))
      .mockResolvedValueOnce(response([fn]));
    const result = await execute(translate({ ...body, messages: [user, reply, user] }));
    const client = JSON.parse(fetch.mock.calls[1][1].body);
    const [, searchCall, searchOutput] = client.input;
    expect(searchCall.execution).toBe("client");
    expect(searchCall.call_id).toBeTruthy();
    expect(searchOutput.call_id).toBe(searchCall.call_id);
    expect(searchOutput.tools.map(t => t.name)).toEqual([lookup.name]);
    expect(JSON.stringify(client)).not.toContain("defer_loading");
    expect((await json(result.response)).content[0].name).toBe(fn.name);
  });

  it("bounds repeated searches and never supplies arbitrary tools on an empty match", async () => {
    const fetch = vi.spyOn(transport, "proxyAwareFetch")
      .mockResolvedValueOnce(new Response("Unsupported tool_search", { status: 400 }))
      .mockImplementation(async () => response([{ ...clientCall, arguments: { query: "unavailable" } }]));
    const events = await stream((await execute()).response);
    expect(fetch).toHaveBeenCalledTimes(6);
    expect(JSON.parse(fetch.mock.calls[2][1].body).input.at(-1).tools).toEqual([]);
    expect(events.some(e => e.delta?.text?.includes("round limit"))).toBe(true);
  });

  it("does not retry unrelated validation failures or a rejected client retry", async () => {
    const fetch = vi.spyOn(transport, "proxyAwareFetch")
      .mockResolvedValueOnce(new Response("Invalid schema", { status: 400 }))
      .mockImplementation(async () => new Response("Unsupported tool_search", { status: 400 }));
    expect(await (await execute()).response.text()).toBe("Invalid schema");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((await execute()).response.status).toBe(400);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect((await execute(wire())).response.status).toBe(400); // native, without Claude marker
    expect(fetch).toHaveBeenCalledTimes(4);
  });
});
