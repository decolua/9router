import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import os from "node:os";

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));

vi.mock("node:child_process", () => ({
  spawn: (...args) => spawnMock(...args),
}));

const { default: AntigravityAcpExecutor } = await import("open-sse/executors/antigravity-acp.js");

// Fake agy ACP subprocess mirroring the live CLI (probed against the installed
// Antigravity CLI): initialize accepts protocolVersion 1; session/new returns
// sessionId + models.availableModels; session/set_model errors on unknown ids;
// prompt streams via session/update { params.update.sessionUpdate } and the
// session/prompt response resolves the turn with {stopReason}.
const MODELS = [
  { modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
  { modelId: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
];

function makeFakeChild() {
  const child = new EventEmitter();
  child.writes = [];
  child.stdin = new EventEmitter();
  child.stdin.destroyed = false;
  child.stdin.write = (data) => {
    child.writes.push(String(data));
    try {
      const msg = JSON.parse(String(data).trim());
      handle(msg);
    } catch {
      /* ignore */
    }
    return true;
  };
  child.stdin.end = () => {
    child.stdin.destroyed = true;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
  };

  const send = (obj) =>
    child.stdout.emit("data", Buffer.from(JSON.stringify(obj) + "\n"));

  function handle(msg) {
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
    } else if (msg.method === "session/new") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "fake-session",
          models: {
            availableModels: MODELS,
            currentModelId: "gemini-4-carbon-low",
          },
        },
      });
    } else if (msg.method === "session/set_model") {
      if (!MODELS.some((m) => m.modelId === msg.params?.modelId)) {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32602, message: `Unknown model ID: ${msg.params?.modelId}` },
        });
      } else {
        send({ jsonrpc: "2.0", id: msg.id, result: {} });
      }
    } else if (msg.method === "session/prompt") {
      // agy prompts for permission before running tools
      send({
        jsonrpc: "2.0",
        id: 777,
        method: "session/request_permission",
        params: {
          sessionId: "fake-session",
          options: [
            { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject-once", name: "Reject", kind: "reject_once" },
          ],
        },
      });
      // Thought chunk first, then the reply, then the turn resolves.
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "fake-session", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "(thinking)" } } },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "fake-session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello world" } } },
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: "end_turn", usage: { inputTokens: 12, outputTokens: 7 } },
      });
    }
  }

  return child;
}

async function runExecute({ model = "gemini-4-carbon-high", body, env = {} } = {}) {
  const child = makeFakeChild();
  spawnMock.mockImplementation((bin, args, opts) => {
    child.bin = bin;
    child.args = args;
    child.opts = opts;
    return child;
  });
  const savedEnv = {};
  for (const [k, v] of Object.entries(env)) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
  const exec = new AntigravityAcpExecutor();
  const { response, url } = await exec.execute({
    model,
    body: body ?? { messages: [{ role: "user", content: "hi" }] },
    credentials: {},
    log: { info() {}, debug() {} },
  });
  const reader = response.body.getReader();
  let acc = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    acc += new TextDecoder().decode(value);
  }
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return { acc, child, url };
}

describe("AntigravityAcpExecutor", () => {
  beforeEach(() => spawnMock.mockReset());

  it("spawns agy acp sandboxed with permission auto-approve by default, without a shell", async () => {
    const { child } = await runExecute();
    expect(child.args).toEqual(["acp", "--sandbox", "--dangerously-skip-permissions"]);
    // shell:true on win32 spawned a visible cmd.exe window per request.
    expect(child.opts.shell).toBeUndefined();
    expect(child.opts.windowsHide).toBe(true);
  });

  it("drops skip-permissions when CLI_AGY_SKIP_PERMISSIONS=0 and rejects permission requests", async () => {
    const { child } = await runExecute({ env: { CLI_AGY_SKIP_PERMISSIONS: "0" } });
    expect(child.args).toEqual(["acp", "--sandbox"]);
    const permReply = child.writes
      .map((w) => JSON.parse(w.trim()))
      .find((m) => m.id === 777);
    expect(permReply.result.outcome.optionId).toBe("reject-once");
  });

  it("approves permission requests by default", async () => {
    const { child } = await runExecute();
    const permReply = child.writes
      .map((w) => JSON.parse(w.trim()))
      .find((m) => m.id === 777);
    expect(permReply.result.outcome).toEqual({ outcome: "selected", optionId: "allow-once" });
  });

  it("omits --sandbox when CLI_AGY_NO_SANDBOX=1", async () => {
    const { child } = await runExecute({ env: { CLI_AGY_NO_SANDBOX: "1" } });
    expect(child.args).toEqual(["acp", "--dangerously-skip-permissions"]);
  });

  it("honors CLI_AGY_BIN for binary resolution", async () => {
    const { child } = await runExecute({ env: { CLI_AGY_BIN: "C:\\custom\\agy.exe" } });
    expect(child.bin).toBe("C:\\custom\\agy.exe");
  });

  it("sends session/new with cwd + mcpServers array, then set_model before prompt", async () => {
    const { child } = await runExecute();
    const writes = child.writes.map((w) => JSON.parse(w.trim()));
    const newMsg = writes.find((m) => m.method === "session/new");
    expect(Array.isArray(newMsg.params.mcpServers)).toBe(true);
    expect(newMsg.params.cwd).toBe(os.tmpdir());
    const setModel = writes.find((m) => m.method === "session/set_model");
    expect(setModel.params.modelId).toBe("gemini-4-carbon-high");
    const prompt = writes.find((m) => m.method === "session/prompt");
    // ordering: set_model (id 3) resolves before prompt (id 4) is sent
    expect(setModel.id).toBeLessThan(prompt.id);
    expect(prompt.params.prompt[0].type).toBe("text");
  });

  it("streams agent_message_chunk as content, thought chunks as reasoning, usage from result", async () => {
    const { acc, url } = await runExecute();
    expect(url).toBe("antigravity://acp/stdio");
    expect(acc).toContain("hello world");
    expect(acc).toContain("reasoning_content");
    expect(acc).toContain('"finish_reason":"stop"');
    expect(acc).toContain('"prompt_tokens":12');
    expect(acc).toContain('"completion_tokens":7');
    expect(acc).toContain("[DONE]");
  });

  it("rejects an unknown model with the available model list (no prompt sent)", async () => {
    const { acc, child } = await runExecute({ model: "gpt-9-ultra" });
    expect(acc).toContain("gemini-4-carbon-high");
    expect(acc).toContain("unknown model");
    expect(acc).toContain("gpt-9-ultra");
    const writes = child.writes.map((w) => JSON.parse(w.trim()));
    expect(writes.some((m) => m.method === "session/prompt")).toBe(false);
  });

  it("forwards inline images as ACP image blocks", async () => {
    const b64 = Buffer.from("fake-png").toString("base64");
    const { child } = await runExecute({
      body: {
        messages: [
          { role: "user", content: [
            { type: "text", text: "what is this?" },
            { type: "image_url", image_url: { url: `data:image/png;base64,${b64}` } },
          ] },
        ],
      },
    });
    const prompt = child.writes
      .map((w) => JSON.parse(w.trim()))
      .find((m) => m.method === "session/prompt");
    const img = prompt.params.prompt.find((x) => x.type === "image");
    expect(img.data).toBe(b64);
    expect(img.mimeType).toBe("image/png");
  });

  it("emits a spawn error chunk when the binary is missing", async () => {
    const child = new EventEmitter();
    child.stdin = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    spawnMock.mockImplementation(() => {
      queueMicrotask(() => child.emit("error", new Error("spawn agy ENOENT")));
      return child;
    });
    const exec = new AntigravityAcpExecutor();
    const { response } = await exec.execute({
      model: "gemini-4-carbon-high",
      body: { messages: [{ role: "user", content: "hi" }] },
      credentials: {},
      log: { info() {}, debug() {} },
    });
    const reader = response.body.getReader();
    let acc = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      acc += new TextDecoder().decode(value);
    }
    expect(acc).toContain("Antigravity CLI not found");
    expect(acc).toContain("[DONE]");
  });
  it("exposes body.tools as a clientTools MCP server in session/new", async () => {
    const body = {
      messages: [{ role: "user", content: "use the weather tool" }],
      tools: [
        {
          type: "function",
          function: {
            name: "get_weather",
            description: "Get the current weather.",
            parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
          },
        },
      ],
    };
    const { child } = await runExecute({ body });
    const writes = child.writes.map((w) => JSON.parse(w.trim()));
    const newMsg = writes.find((m) => m.method === "session/new");
    expect(newMsg.params.mcpServers).toEqual([{ name: "clientTools", command: expect.any(String), args: expect.any(Array), env: expect.any(Object) }]);
  });

  it("bridges a client-tool invocation to an OpenAI tool_calls chunk and ends the turn", async () => {
    // NOTE: this test drives a synthetic fake child; the MCP script itself is
    // written by ensureAgyClientToolsScript during execute.
    const child2 = new EventEmitter();
    child2.writes = [];
    child2.stdin = new EventEmitter();
    child2.stdin.destroyed = false;
    child2.stdin.write = (data) => {
      child2.writes.push(String(data));
      try {
        const msg = JSON.parse(String(data).trim());
        if (msg.method === "initialize") {
          emit({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === "session/new") {
          emit({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "fake2", models: { availableModels: MODELS, currentModelId: "gemini-4-carbon-low" } } });
        } else if (msg.method === "session/set_model") {
          emit({ jsonrpc: "2.0", id: msg.id, result: {} });
        } else if (msg.method === "session/prompt") {
          emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "fake2", update: { sessionUpdate: "tool_call", toolCallId: "call_agy1", title: "Calling mcp_lookup from clientTools", name: "mcp_lookup", args: { q: "x" } } } });
        }
      } catch {}
      return true;
    };
    child2.stdin.end = () => { child2.stdin.destroyed = true; };
    child2.stdout = new EventEmitter();
    child2.stderr = new EventEmitter();
    child2.killed = false;
    child2.kill = () => { child2.killed = true; };
    const emit = (obj) => child2.stdout.emit("data", Buffer.from(JSON.stringify(obj) + "\n"));
    spawnMock.mockImplementation(() => child2);
    const exec = new AntigravityAcpExecutor();
    const { response } = await exec.execute({
      model: "gemini-4-carbon-high",
      body: {
        messages: [{ role: "user", content: "use the lookup tool" }],
        tools: [{ type: "function", function: { name: "lookup", description: "Lookup.", parameters: { type: "object", properties: {} } } }],
      },
      credentials: {},
      log: { info() {}, debug() {} },
    });
    const reader = response.body.getReader();
    let acc = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      acc += new TextDecoder().decode(value);
    }
    expect(acc).toContain('"finish_reason":"tool_calls"');
    expect(acc).toContain('"name":"lookup"');
    expect(acc).toContain("[DONE]");
  });

  afterEach(() => {
    delete process.env.CLI_AGY_BIN;
    delete process.env.CLI_AGY_SKIP_PERMISSIONS;
    delete process.env.CLI_AGY_NO_SANDBOX;
  });
});
