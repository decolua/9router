import { describe, expect, it, vi } from "vitest";
import "../translator/registerAll.js";
import { initState, translateRequest, translateResponse } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { translateNonStreamingResponse } from "../../open-sse/handlers/chatCore/nonStreamingHandler.js";
import { handleForcedSSEToJson } from "../../open-sse/handlers/chatCore/sseToJsonHandler.js";
import { handleStreamingResponse } from "../../open-sse/handlers/chatCore/streamingHandler.js";
import { createStreamController } from "../../open-sse/utils/streamHandler.js";

vi.mock("@/lib/usageDb.js", () => ({
  appendRequestLog: vi.fn(async () => {}), saveRequestDetail: vi.fn(async () => {}), saveRequestUsage: vi.fn(async () => {}),
}));

const { OPENAI: chat, OPENAI_RESPONSES: responses, CLAUDE, GEMINI, ANTIGRAVITY } = FORMATS;
const parameters = { type: "object", properties: { message: { type: "string" } }, required: ["message"] };
const spawn = { type: "function", name: "spawn_agent", description: "Spawn an agent", parameters, strict: true };
const exec = { type: "custom", name: "exec", format: { syntax: "lark", definition: "start: /.+/" } };
const group = (name, ...tools) => ({ type: "namespace", name, tools });
const agents = group("collaboration", spawn);
const functions = group("functions", exec);
const user = { role: "user", content: "Test" };
const lite = { type: "additional_tools", role: "developer", tools: [functions] };
const translate = (body, target = chat) => translateRequest(responses, target, "test", structuredClone(body), true);
const names = out => out.tools.map(tool => tool.function.name);
const call = (name, args) => ({ id: "call_1", index: 0, type: "function", function: { name, arguments: args } });
const expected = { name: "exec", namespace: "functions", type: "custom_tool_call", call_id: "call_1", input: "text(1);" };
const args = JSON.stringify({ input: expected.input });
const json = (out, name, value = args) => translateNonStreamingResponse(
  { choices: [{ message: { tool_calls: [call(name, value)] } }] }, chat, responses, out._customToolNames, out._toolNameMap,
).output[0];
const chunk = tc => ({ choices: [{ delta: { tool_calls: [tc] } }] });
function events(out, chunks, target = chat) {
  const state = { ...initState(responses), targetFormat: target, toolNameMap: out._toolNameMap, customToolNames: new Set(out._customToolNames) };
  return [...chunks, null].flatMap(c => translateResponse(target, responses, c, state));
}

describe("Codex namespace declarations", () => {
  it("keeps child schema, description, strictness and custom grammar across both declaration locations", () => {
    const out = translate({ tools: [agents], input: [lite, user] });
    expect(out.tools).toHaveLength(2);
    expect(out.tools[0].function).toMatchObject({ parameters, strict: true, description: expect.stringContaining(spawn.description) });
    expect(out.tools[1].function.description).toContain(exec.format.definition);
    expect(out.tools[1].function.parameters.required).toEqual(["input"]);
    expect(names(out)).not.toContain("functions");
  });

  it("ignores malformed declarations, hosted tools and spoofed internal metadata", () => {
    const out = translate({ input: [null, user], tools: [group("bad", null, { ...exec, name: " " }),
      { type: "web_search", name: "hosted" }, { type: "tool_search" }, group("tools", { ...spawn, defer_loading: true })],
      _customToolNames: ["spawn_agent"], _toolNameMap: { size: 1 }, _namespaceToolMap: { size: 1 } });
    expect(out.tools).toHaveLength(1);
    expect(out.tools[0].function).not.toHaveProperty("defer_loading");
    expect(out._namespaceToolMap).toBeUndefined();
    expect(out._customToolNames).toBeUndefined();
    expect(json(out, names(out)[0])).toMatchObject({ type: "function_call", name: spawn.name, namespace: "tools" });
  });

  it("keeps aliases stable, bounded and reversible without colliding with plain tools", () => {
    const originals = ["a.b", "a/b", "漢字", "y".repeat(200)];
    const tools = [group("x".repeat(200), ...originals.map(name => ({ ...spawn, name })))];
    const out = translate({ input: [], tools });
    const flat = names(out);
    expect(new Set(flat).size).toBe(originals.length);
    expect(flat).toEqual(names(translate({ input: [], tools })));
    for (const name of flat) expect(name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    expect(flat.map(name => json(out, name).name)).toEqual(originals);
    const mixed = translate({ input: [], tools: [...tools, { ...spawn, name: flat[0] }] });
    expect(new Set(names(mixed)).size).toBe(originals.length + 1);
    expect(json(mixed, flat[0])).not.toHaveProperty("namespace");
  });

  it("deduplicates repeated declarations without guessing between groups or plain tools", () => {
    const out = translate({ input: [lite, user], tools: [functions, group("other", exec), { ...spawn, name: "functions.exec" }] });
    const [first, second] = names(out);
    expect(out.tools).toHaveLength(3);
    expect(json(out, first)).toMatchObject(expected);
    expect(json(out, second).namespace).toBe("other");
    expect(json(out, "exec")).not.toHaveProperty("namespace");
    expect(json(out, "functions.exec")).toMatchObject({ name: "functions.exec", type: "function_call" });
  });

  it.each(["functions.exec", "exec"])("accepts unambiguous provider spelling %s only for this request", name => {
    const out = translate({ input: [lite, user] });
    expect(json(out, name)).toMatchObject(expected);
    expect(json(translate({ input: [user], tools: [agents] }), name)).not.toHaveProperty("namespace");
  });

  it.each(["function", "custom"])("maps named %s choices and replay even before the declaration", type => {
    const tool = type === "custom" ? exec : spawn;
    const choice = { type, namespace: "functions", name: tool.name };
    const history = { ...choice, type: type === "custom" ? "custom_tool_call" : "function_call", call_id: "old", input: "x", arguments: "{}" };
    const out = translate({ tool_choice: choice, input: [history, { type: `${history.type}_output`, call_id: "old", output: "ok" },
      { ...lite, tools: [group("functions", tool)] }, user] });
    expect(out.tool_choice).toEqual({ type: "function", function: { name: names(out)[0] } });
    expect(out.messages[0].tool_calls[0].function.name).toBe(names(out)[0]);
    expect(out.messages[1]).toMatchObject({ role: "tool", tool_call_id: "old", content: "ok" });
  });

  it("does not revive retired tools or classify a new function by old custom history", () => {
    const input = [expected, user];
    const out = translate({ input, tools: [agents] });
    const old = out.messages[0].tool_calls[0].function.name;
    expect(json(out, old)).not.toHaveProperty("namespace");
    const current = translate({ input, tools: [group("functions", { ...spawn, name: "exec" })] });
    expect(json(current, names(current)[0]).type).toBe("function_call");
  });

  it.each([chat, CLAUDE, GEMINI])("rejects invalid choices and conflicting declarations before dispatch to %s", target => {
    const body = { input: [lite, user] };
    expect(translate({ ...body, tools: [group("functions", { ...spawn, name: "exec" })] }, target)).toBeNull();
    for (const name of ["", "missing", "exec"]) {
      expect(translate({ ...body, tool_choice: { type: "function", namespace: "functions", name } }, target)).toBeNull();
    }
  });

  it("does not flatten native Responses or Lite requests", () => {
    const body = { input: [lite, user], tools: [agents] };
    expect(translate(body, responses)).toMatchObject(body);
    expect(translate(body, responses)._toolNameMap).toBeUndefined();
  });
});

describe("Codex namespace responses", () => {
  it.each([CLAUDE, GEMINI])("restores %s JSON with original call ID and raw input", target => {
    const out = translate({ input: [lite, user] }, target);
    const name = target === CLAUDE ? out.tools[0].name : out.tools[0].functionDeclarations[0].name;
    const raw = target === CLAUDE
      ? { content: [{ type: "tool_use", name, id: expected.call_id, input: { input: expected.input } }] }
      : { candidates: [{ content: { parts: [{ functionCall: { name, id: expected.call_id, args: { input: expected.input } } }] } }] };
    expect(translateNonStreamingResponse(raw, target, responses, out._customToolNames, out._toolNameMap).output).toMatchObject([expected]);
  });

  it("keeps both kinds of tools distinct through the Antigravity pivot", () => {
    const out = translate({ input: [user], tools: [functions, agents] }, ANTIGRAVITY);
    const [first, second] = out.request.tools[0].functionDeclarations;
    const parts = [
      { functionCall: { id: expected.call_id, name: first.name, args: { input: expected.input } } },
      { functionCall: { id: "call_2", name: second.name, args: { message: "test" } } },
    ];
    const result = events(out, [{ response: { candidates: [{ content: { parts }, finishReason: "STOP" }] } }], ANTIGRAVITY);
    expect(result.at(-1).data.response.output).toMatchObject([expected,
      { type: "function_call", namespace: agents.name, name: spawn.name, arguments: '{"message":"test"}', call_id: "call_2" }]);
  });

  it.each([spawn, exec])("preserves fragmented $type names and never rewrites argument data", tool => {
    const out = translate({ input: [user], tools: [group("demo", tool)] });
    const name = names(out)[0];
    const raw = JSON.stringify({ name, namespace: "other" });
    const value = tool === exec ? JSON.stringify({ input: raw }) : raw;
    const result = events(out, [chunk(call(name.slice(0, 5), "")), chunk(call(name.slice(5), value.slice(0, 5))), chunk(call("", value.slice(5)))]);
    const identity = { namespace: "demo", name: tool.name, call_id: "call_1" };
    expect(result.find(e => e.event === "response.output_item.added").data.item).toMatchObject(identity);
    const done = result.find(e => e.event === "response.output_item.done").data.item;
    expect(done).toMatchObject({ ...identity, ...(tool === exec ? { input: raw } : { arguments: raw }) });
    expect(result.at(-1).data.response.output).toEqual([done]);
    expect(json(out, name, value)).toEqual(done);
  });

  it("restores provider aliases before classifying the tool", () => {
    const out = translate({ input: [lite, user] });
    out._toolNameMap = new Map([...out._toolNameMap, ["provider_alias", names(out)[0]]]);
    expect(json(out, "provider_alias")).toMatchObject(expected);
  });

  it.each([true, false])("round-trips Lite custom and ordinary SSE calls once (stream=%s)", async stream => {
    const body = { input: [lite, user], tools: [agents] };
    const out = translate(body);
    const [first, second] = names(out);
    const chunks = [chunk(call(first, "{}")), chunk({ ...call(second, args), index: 1, id: "call_2" }), { choices: [{ delta: {}, finish_reason: "tool_calls" }] }];
    const raw = chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
    const done = vi.fn();
    const handler = stream ? handleStreamingResponse : handleForcedSSEToJson;
    const result = await handler({
      providerResponse: new Response(raw, { headers: { "content-type": "text/event-stream" } }),
      sourceFormat: responses, targetFormat: chat, provider: "test", model: "test", body, stream, requestStartTime: Date.now(),
      toolNameMap: out._toolNameMap, customToolNames: out._customToolNames, streamController: createStreamController(),
      onTerminal: done, trackDone: done, appendLog: vi.fn(),
    });
    expect(result.success).toBe(true);
    const output = [{ namespace: agents.name, name: spawn.name, type: "function_call", call_id: "call_1" }, { ...expected, call_id: "call_2" }];
    if (stream) {
      const frames = (await result.response.text()).split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)));
      expect(frames.filter(e => e.type === "response.output_item.done").map(e => e.item)).toMatchObject(output);
      expect(frames.filter(e => e.type === "response.completed")).toMatchObject([{ response: { output } }]);
      expect(done).toHaveBeenCalled();
    } else {
      expect((await result.response.json()).output).toMatchObject(output);
      expect(done).toHaveBeenCalledTimes(1);
    }
  });

  it("replaces earlier definitions when additional_tools redefines a namespaced tool", () => {
    const body = {
      model: "vertex/gemini-4-hydrogen",
      tools: [{ type: "web_search" }],
      input: [
        {
          type: "additional_tools",
          tools: [
            {
              type: "namespace",
              name: "collaboration",
              description: "Multi-agent tools",
              tools: [
                { type: "function", name: "spawn_agent", description: "old desc", parameters: { type: "object", properties: { a: { type: "string" } } } },
                { type: "function", name: "wait_agent", description: "wait desc", parameters: { type: "object" } },
              ],
            },
          ],
        },
        { role: "user", content: "hi" },
        {
          type: "additional_tools",
          tools: [
            {
              type: "namespace",
              name: "collaboration",
              description: "Multi-agent tools v2",
              tools: [
                { type: "function", name: "spawn_agent", description: "new desc", parameters: { type: "object", properties: { b: { type: "number" } } } },
              ],
            },
          ],
        },
      ],
    };
    const out = translate(body);
    const spawnTools = out.tools.filter(t => t.function?.name?.startsWith("ns_spawn_agent_"));
    expect(spawnTools).toHaveLength(1);
    expect(spawnTools[0].function.description).toContain("new desc");
    expect(spawnTools[0].function.description).not.toContain("old desc");
    expect(spawnTools[0].function.parameters.properties).toHaveProperty("b");
    expect(out.tools.filter(t => t.function?.name?.startsWith("ns_wait_agent_"))).toHaveLength(1);
    expect(out.tools).toHaveLength(2);
  });

  it("replaces earlier top-level function definitions when redefined in additional_tools", () => {
    const body = {
      model: "vertex/gemini-4-hydrogen",
      tools: [
        { type: "function", name: "exec_command", description: "v1", parameters: { type: "object" } },
      ],
      input: [
        { role: "user", content: "hi" },
        {
          type: "additional_tools",
          tools: [
            { type: "function", name: "exec_command", description: "v2", parameters: { type: "object", properties: { cmd: { type: "string" } } } },
          ],
        },
      ],
    };
    const out = translate(body);
    expect(out.tools).toHaveLength(1);
    expect(out.tools[0].function.name).toBe("exec_command");
    expect(out.tools[0].function.description).toBe("v2");
  });
});
