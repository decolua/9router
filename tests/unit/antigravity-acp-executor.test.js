import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));

vi.mock("node:child_process", () => ({
  spawn: (...args) => spawnMock(...args),
}));

const { default: AntigravityAcpExecutor } = await import("open-sse/executors/antigravity-acp.js");
const { buildPromptText, buildAcpPromptBlocks, resolveWorkspaceCwd } = await import("open-sse/executors/acpPrompt.js");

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
  it("exposes body.tools as an HTTP clientTools MCP server in session/new without skip-permissions", async () => {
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
    expect(child.args).toEqual(["acp", "--sandbox"]);
    expect(child.opts.env.NO_PROXY).toContain("127.0.0.1");
    const writes = child.writes.map((w) => JSON.parse(w.trim()));
    const newMsg = writes.find((m) => m.method === "session/new");
    expect(newMsg.params.mcpServers).toEqual([
      { type: "http", name: "clientTools", url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/), headers: [] },
    ]);
    expect(newMsg.params._meta?.antigravity?.systemPrompt?.append).toContain("mcp_clientTools_");
  });

  it("serves HTTP MCP endpoints (server/discover, initialize, tools/list, 404 GET) and closes after turn", async () => {
    let mcpUrl = null;
    let probeDone = null;
    const child2 = new EventEmitter();
    child2.writes = [];
    child2.stdin = new EventEmitter();
    child2.stdin.destroyed = false;
    child2.stdin.write = (data) => {
      child2.writes.push(String(data));
      const msg = JSON.parse(String(data).trim());
      if (msg.method === "initialize") {
        emit({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === "session/new") {
        mcpUrl = msg.params.mcpServers[0].url;
        emit({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-http", models: { availableModels: MODELS, currentModelId: "gemini-4-carbon-low" } } });
      } else if (msg.method === "session/set_model") {
        emit({ jsonrpc: "2.0", id: msg.id, result: {} });
      } else if (msg.method === "session/prompt") {
        probeDone = (async () => {
          const wellKnown = await fetch(mcpUrl.replace("/mcp", "/.well-known/oauth-protected-resource"));
          expect(wellKnown.status).toBe(404);
          const disc = await fetch(mcpUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover" }),
          }).then((r) => r.json());
          expect(disc.error.code).toBe(-32601);
          const init = await fetch(mcpUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize" }),
          }).then((r) => r.json());
          expect(init.result.protocolVersion).toBe("2024-11-05");
          expect(init.result.capabilities.tools).toEqual({});
          const list = await fetch(mcpUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
          }).then((r) => r.json());
          expect(list.result.tools.map((t) => t.name)).toEqual(["read-file_v1"]);
          emit({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        })();
      }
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
        messages: [{ role: "user", content: "hi" }],
        tools: [{ type: "function", function: { name: "read-file.v1", description: "Read", parameters: { type: "object", properties: {} } } }],
      },
      credentials: {},
      log: { info() {}, debug() {} },
    });
    const reader = response.body.getReader();
    while (!(await reader.read()).done) {}
    await probeDone;
    await expect(fetch(mcpUrl)).rejects.toThrow();
  });

  it("bridges a client-tool invocation to an OpenAI tool_calls chunk and ends the turn", async () => {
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
          emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "fake2", update: { sessionUpdate: "tool_call", toolCallId: "call_agy1", title: "Run mcp_clientTools_lookup", name: "mcp_clientTools_lookup", args: { q: "x", toolSummary: "Lookup x" } } } });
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
    expect(acc).toContain('\\"q\\":\\"x\\"');
    expect(acc).not.toContain("toolSummary");
    expect(acc).toContain("[DONE]");
  });

  it("bridges an agy >= 1.6 call_mcp_tool wrapper to an OpenAI tool_calls chunk and ends the turn", async () => {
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
          emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "fake2", update: { sessionUpdate: "tool_call", toolCallId: "call_agy1", title: "MCP Tool lookup", name: "call_mcp_tool", rawInput: { ServerName: "clientTools", ToolName: "lookup", Arguments: { q: "x" } } } } });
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
    expect(acc).toContain('\\"q\\":\\"x\\"');
    expect(acc).not.toContain("toolSummary");
    expect(acc).toContain("[DONE]");
  });

  it("rejects built-in tool permission requests and ignores unrelated MCP servers when body.tools is present", async () => {
    const child2 = new EventEmitter();
    child2.writes = [];
    child2.stdin = new EventEmitter();
    child2.stdin.destroyed = false;
    child2.stdin.write = (data) => {
      child2.writes.push(String(data));
      const msg = JSON.parse(String(data).trim());
      if (msg.method === "initialize") {
        emit({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === "session/new") {
        emit({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-rej", models: { availableModels: MODELS, currentModelId: "gemini-4-carbon-low" } } });
      } else if (msg.method === "session/set_model") {
        emit({ jsonrpc: "2.0", id: msg.id, result: {} });
      } else if (msg.method === "session/prompt") {
        emit({
          jsonrpc: "2.0",
          id: 888,
          method: "session/request_permission",
          params: {
            sessionId: "s-rej",
            toolCall: { toolCallId: "builtin_1", name: "read_file", rawInput: { path: "package.json" } },
            options: [
              { optionId: "allow-once", kind: "allow_once" },
              { optionId: "reject-once", kind: "reject_once" },
            ],
          },
        });
        emit({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: "s-rej", update: { sessionUpdate: "tool_call", toolCallId: "other_1", name: "mcp_atlassian_get_issue", args: { key: "ABC-1" } } },
        });
        emit({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: "s-rej", update: { sessionUpdate: "tool_call", toolCallId: "client_1", name: "mcp_clientTools_read", args: { path: "package.json" } } },
        });
      }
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
        messages: [{ role: "user", content: "read package.json" }],
        tools: [{ type: "function", function: { name: "read", description: "Read", parameters: { type: "object", properties: { path: { type: "string" } } } } }],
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
    const permReply = child2.writes.map((w) => JSON.parse(w.trim())).find((m) => m.id === 888);
    expect(permReply.result.outcome.optionId).toBe("reject-once");
    expect(acc).not.toContain("mcp_atlassian_get_issue");
    expect(acc).toContain('"name":"read"');
    expect(acc).toContain('"finish_reason":"tool_calls"');
  });

  it("sanitizes dotted tool names in MCP and maps them back to the original OpenAI name", async () => {
    const child2 = new EventEmitter();
    child2.writes = [];
    child2.stdin = new EventEmitter();
    child2.stdin.destroyed = false;
    child2.stdin.write = (data) => {
      child2.writes.push(String(data));
      const msg = JSON.parse(String(data).trim());
      if (msg.method === "initialize") emit({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
      else if (msg.method === "session/new") emit({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-dot", models: { availableModels: MODELS, currentModelId: "gemini-4-carbon-low" } } });
      else if (msg.method === "session/set_model") emit({ jsonrpc: "2.0", id: msg.id, result: {} });
      else if (msg.method === "session/prompt") {
        emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-dot", update: { sessionUpdate: "tool_call", toolCallId: "c1", name: "mcp_clientTools_read-file_v1", args: { path: "a.txt" } } } });
      }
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
        messages: [{ role: "user", content: "read a.txt" }],
        tools: [{ type: "function", function: { name: "read-file.v1", description: "Read", parameters: { type: "object", properties: { path: { type: "string" } } } } }],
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
    expect(acc).toContain('"name":"read-file.v1"');
    expect(acc).toContain('"finish_reason":"tool_calls"');
  });

  it("replays seeded tool result for matching args without ending turn, while bridging new args", async () => {
    const makeChildForCall = (callArgs, replyAfter) => {
      const c = new EventEmitter();
      c.writes = [];
      c.stdin = new EventEmitter();
      c.stdin.destroyed = false;
      c.stdin.write = (data) => {
        c.writes.push(String(data));
        const msg = JSON.parse(String(data).trim());
        if (msg.method === "initialize") emit({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
        else if (msg.method === "session/new") emit({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-seed", models: { availableModels: MODELS, currentModelId: "gemini-4-carbon-low" } } });
        else if (msg.method === "session/set_model") emit({ jsonrpc: "2.0", id: msg.id, result: {} });
        else if (msg.method === "session/prompt") {
          emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-seed", update: { sessionUpdate: "tool_call", toolCallId: "tc_1", name: "mcp_clientTools_read", args: callArgs } } });
          if (replyAfter) {
            emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-seed", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done: AAA" } } } });
            emit({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
          }
        }
        return true;
      };
      c.stdin.end = () => { c.stdin.destroyed = true; };
      c.stdout = new EventEmitter();
      c.stderr = new EventEmitter();
      c.killed = false;
      c.kill = () => { c.killed = true; };
      const emit = (obj) => c.stdout.emit("data", Buffer.from(JSON.stringify(obj) + "\n"));
      return c;
    };

    const messages = [
      { role: "user", content: "read a.js" },
      { role: "assistant", content: null, tool_calls: [{ id: "prev_1", type: "function", function: { name: "read", arguments: JSON.stringify({ path: "a.js" }) } }] },
      { role: "tool", tool_call_id: "prev_1", content: "AAA" },
    ];
    const tools = [{ type: "function", function: { name: "read", description: "Read", parameters: { type: "object", properties: { path: { type: "string" } } } } }];

    // 1) Different args (b.js) -> bridges to client
    spawnMock.mockImplementationOnce(() => makeChildForCall({ path: "b.js" }, false));
    const exec = new AntigravityAcpExecutor();
    const res1 = await exec.execute({ model: "gemini-4-carbon-high", body: { messages, tools }, credentials: {}, log: { info() {}, debug() {} } });
    const r1 = res1.response.body.getReader();
    let acc1 = "";
    while (true) { const { value, done } = await r1.read(); if (done) break; acc1 += new TextDecoder().decode(value); }
    expect(acc1).toContain('"finish_reason":"tool_calls"');
    expect(acc1).toContain('\\"path\\":\\"b.js\\"');

    // 2) Exact seeded args (a.js) -> does NOT end turn, lets agent finish with stop
    spawnMock.mockImplementationOnce(() => makeChildForCall({ path: "a.js" }, true));
    const res2 = await exec.execute({ model: "gemini-4-carbon-high", body: { messages, tools }, credentials: {}, log: { info() {}, debug() {} } });
    const r2 = res2.response.body.getReader();
    let acc2 = "";
    while (true) { const { value, done } = await r2.read(); if (done) break; acc2 += new TextDecoder().decode(value); }
    expect(acc2).toContain("Done: AAA");
    expect(acc2).toContain('"finish_reason":"stop"');
  });

  it("accounts for numeric usage_update on early tool_calls and cachedReadTokens/thoughtTokens on final result", async () => {
    // 1) Early tool_calls preserves numeric usage_update.used
    const c1 = new EventEmitter();
    c1.writes = [];
    c1.stdin = new EventEmitter();
    c1.stdin.destroyed = false;
    c1.stdin.write = (data) => {
      c1.writes.push(String(data));
      const msg = JSON.parse(String(data).trim());
      if (msg.method === "initialize") emit({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
      else if (msg.method === "session/new") emit({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-u1", models: { availableModels: MODELS, currentModelId: "gemini-4-carbon-low" } } });
      else if (msg.method === "session/set_model") emit({ jsonrpc: "2.0", id: msg.id, result: {} });
      else if (msg.method === "session/prompt") {
        emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-u1", update: { sessionUpdate: "usage_update", used: 17118, size: 1048576 } } });
        emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-u1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Need to ping example.com first." } } } });
        emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-u1", update: { sessionUpdate: "tool_call", toolCallId: "tc_u1", name: "mcp_clientTools_ping", args: { target: "example.com" } } } });
      }
      return true;
    };
    c1.stdin.end = () => { c1.stdin.destroyed = true; };
    c1.stdout = new EventEmitter();
    c1.stderr = new EventEmitter();
    c1.killed = false;
    c1.kill = () => { c1.killed = true; };
    const emit = (obj) => c1.stdout.emit("data", Buffer.from(JSON.stringify(obj) + "\n"));
    spawnMock.mockImplementationOnce(() => c1);

    const exec = new AntigravityAcpExecutor();
    const res1 = await exec.execute({
      model: "gemini-4-carbon-high",
      body: { messages: [{ role: "user", content: "ping" }], tools: [{ type: "function", function: { name: "ping", parameters: { type: "object", properties: {} } } }] },
      credentials: {},
      log: { info() {}, debug() {} },
    });
    const r1 = res1.response.body.getReader();
    let acc1 = "";
    while (true) { const { value, done } = await r1.read(); if (done) break; acc1 += new TextDecoder().decode(value); }
    expect(acc1).toContain('"prompt_tokens":17118');
    const finishLine1 = acc1.split("\n").find((l) => l.includes('"finish_reason":"tool_calls"'));
    const usage1 = JSON.parse(finishLine1.slice(6)).usage;
    expect(usage1.prompt_tokens).toBe(17118);
    expect(usage1.completion_tokens).toBeGreaterThan(0);
    expect(usage1.total_tokens).toBe(usage1.prompt_tokens + usage1.completion_tokens);
    expect(usage1.completion_tokens_details?.reasoning_tokens).toBeGreaterThan(0);

    // 2) Final session/prompt result includes cachedReadTokens + thoughtTokens
    const c2 = new EventEmitter();
    c2.writes = [];
    c2.stdin = new EventEmitter();
    c2.stdin.destroyed = false;
    c2.stdin.write = (data) => {
      c2.writes.push(String(data));
      const msg = JSON.parse(String(data).trim());
      if (msg.method === "initialize") emit2({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
      else if (msg.method === "session/new") emit2({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-u2", models: { availableModels: MODELS, currentModelId: "gemini-4-carbon-low" } } });
      else if (msg.method === "session/set_model") emit2({ jsonrpc: "2.0", id: msg.id, result: {} });
      else if (msg.method === "session/prompt") {
        emit2({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-u2", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
        emit2({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 100, cachedReadTokens: 400, outputTokens: 20, thoughtTokens: 10, totalTokens: 530 } } });
      }
      return true;
    };
    c2.stdin.end = () => { c2.stdin.destroyed = true; };
    c2.stdout = new EventEmitter();
    c2.stderr = new EventEmitter();
    c2.killed = false;
    c2.kill = () => { c2.killed = true; };
    const emit2 = (obj) => c2.stdout.emit("data", Buffer.from(JSON.stringify(obj) + "\n"));
    spawnMock.mockImplementationOnce(() => c2);

    const res2 = await exec.execute({
      model: "gemini-4-carbon-high",
      body: { messages: [{ role: "user", content: "hi" }] },
      credentials: {},
      log: { info() {}, debug() {} },
    });
    const r2 = res2.response.body.getReader();
    let acc2 = "";
    while (true) { const { value, done } = await r2.read(); if (done) break; acc2 += new TextDecoder().decode(value); }
    expect(acc2).toContain('"prompt_tokens":500');
    expect(acc2).toContain('"completion_tokens":30');
    expect(acc2).toContain('"total_tokens":530');
    expect(acc2).toContain('"cached_tokens":400');
    expect(acc2).toContain('"reasoning_tokens":10');
  });

  afterEach(() => {
    delete process.env.CLI_AGY_BIN;
    delete process.env.CLI_AGY_SKIP_PERMISSIONS;
    delete process.env.CLI_AGY_NO_SANDBOX;
  });
});

describe("acpPrompt helpers", () => {
  it("budgets buildPromptText to maxChars while keeping [System] and the latest [User] turn", () => {
    const msgs = [
      { role: "developer", content: "Follow strict rules." },
      { role: "user", content: "old turn " + "A".repeat(1500) },
      { role: "assistant", content: "old reply " + "B".repeat(1500) },
      { role: "user", content: "FINAL_TAIL_MARKER" },
    ];
    const out = buildPromptText(msgs, { maxChars: 600 });
    expect(out.length).toBeLessThanOrEqual(600);
    expect(out).toContain("[System]\nFollow strict rules.");
    expect(out).toContain("FINAL_TAIL_MARKER");
    expect(out).toContain("earlier message(s) omitted");
  });

  it("handles developer role and Responses API function_call / function_call_output / input_text", () => {
    const out = buildPromptText([
      { role: "developer", content: [{ type: "input_text", text: "Sys" }] },
      { type: "function_call", call_id: "fc_1", name: "get_weather", arguments: '{"city":"Jakarta"}' },
      { type: "function_call_output", call_id: "fc_1", output: "31C" },
    ]);
    expect(out).toContain("[System]\nSys");
    expect(out).toContain("[Tool call get_weather id=fc_1]");
    expect(out).toContain("[Tool]\n[Tool result id=fc_1]\n31C");
  });

  it("extracts workspace cwd from <cwd>, current working directory, Primary working directory, and Working directory", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-cwd-"));
    try {
      expect(resolveWorkspaceCwd({ messages: [{ role: "user", content: `<cwd>${tmpDir}</cwd>` }] })).toBe(tmpDir);
      expect(resolveWorkspaceCwd({ messages: [{ role: "system", content: `current working directory: '${tmpDir}'` }] })).toBe(tmpDir);
      expect(resolveWorkspaceCwd({ messages: [{ role: "system", content: `Primary working directory: ${tmpDir}.` }] })).toBe(tmpDir);
      expect(resolveWorkspaceCwd({ messages: [{ role: "system", content: `Working directory: ${tmpDir}` }] })).toBe(tmpDir);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("strips base64 out of OpenAI role=tool image parts and extracts ACP image blocks", () => {
    const b64 = Buffer.from("png-bytes").toString("base64");
    const blocks = buildAcpPromptBlocks([
      {
        role: "tool",
        tool_call_id: "tc_img1",
        content: [
          { type: "text", text: "Screenshot ok" },
          { type: "image_url", image_url: { url: `data:image/png;base64,${b64}` } },
        ],
      },
    ]);
    expect(blocks[0].type).toBe("text");
    expect(blocks[0].text).toContain("Screenshot ok");
    expect(blocks[0].text).toContain("[image attached]");
    expect(blocks[0].text).not.toContain(b64);
    expect(blocks.slice(1)).toEqual([{ type: "image", data: b64, mimeType: "image/png" }]);
  });

  it("extracts nested Claude tool_result images and Responses function_call_output input_image without dumping base64", () => {
    const jpgB64 = Buffer.from("jpg-bytes").toString("base64");
    const webpB64 = Buffer.from("webp-bytes").toString("base64");
    const blocks = buildAcpPromptBlocks([
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "tu_1",
            content: [{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: jpgB64 } }],
          },
        ],
      },
      {
        type: "function_call_output",
        call_id: "fc_img",
        output: [{ type: "input_image", image_url: `data:image/webp;base64,${webpB64}` }],
      },
    ]);
    expect(blocks[0].text).toContain("[image attached]");
    expect(blocks[0].text).not.toContain(jpgB64);
    expect(blocks[0].text).not.toContain(webpB64);
    expect(blocks.slice(1)).toEqual([
      { type: "image", data: jpgB64, mimeType: "image/jpeg" },
      { type: "image", data: webpB64, mimeType: "image/webp" },
    ]);
  });

  it("caps extracted images to the newest maxImages blocks", () => {
    const imgs = ["1", "2", "3", "4"].map((n) => Buffer.from(`img-${n}`).toString("base64"));
    const blocks = buildAcpPromptBlocks(
      imgs.map((d) => ({ role: "user", content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${d}` } }] })),
      { maxImages: 2 }
    );
    expect(blocks.filter((b) => b.type === "image")).toEqual([
      { type: "image", data: imgs[2], mimeType: "image/png" },
      { type: "image", data: imgs[3], mimeType: "image/png" },
    ]);
  });
});

describe("AntigravityAcpExecutor quota handling", () => {
  function quotaChild(mode) {
    const c = new EventEmitter();
    c.writes = [];
    c.stdin = new EventEmitter();
    c.stdin.destroyed = false;
    const emit = (obj) => c.stdout.emit("data", Buffer.from(JSON.stringify(obj) + "\n"));
    const MSG = "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h51m5s.";
    c.stdin.write = (data) => {
      c.writes.push(String(data));
      const msg = JSON.parse(String(data).trim());
      if (msg.method === "initialize") emit({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
      else if (msg.method === "session/new") emit({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "q1", models: { availableModels: MODELS, currentModelId: "gemini-4-carbon-low" } } });
      else if (msg.method === "session/set_model") emit({ jsonrpc: "2.0", id: msg.id, result: {} });
      else if (msg.method === "session/prompt") {
        if (mode === "error") {
          emit({ jsonrpc: "2.0", id: msg.id, error: { code: 429, message: MSG } });
        } else {
          emit({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "q1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\u26a0 " + MSG } } } });
          emit({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        }
      }
      return true;
    };
    c.stdin.end = () => { c.stdin.destroyed = true; };
    c.stdout = new EventEmitter();
    c.stderr = new EventEmitter();
    c.killed = false;
    c.kill = () => { c.killed = true; };
    return c;
  }

  for (const mode of ["chunk", "error"]) {
    it(`returns a non-OK 429 (not a 200 stream) when quota is reported via ${mode}`, async () => {
      spawnMock.mockImplementationOnce(() => quotaChild(mode));
      const exec = new AntigravityAcpExecutor();
      const res = await exec.execute({
        model: "gemini-4-carbon-high",
        body: { messages: [{ role: "user", content: "hi" }] },
        credentials: {},
        log: { info() {}, debug() {} },
      });
      expect(res.response.status).toBe(429);
      const bodyText = await res.response.text();
      expect(bodyText).toContain("Individual quota reached");
      const parsed = exec.parseError(res.response, bodyText);
      expect(parsed.status).toBe(429);
      const expected = 3 * 3600_000 + 51 * 60_000 + 5_000;
      expect(parsed.resetsAtMs - Date.now()).toBeGreaterThan(expected - 5000);
      expect(parsed.resetsAtMs - Date.now()).toBeLessThanOrEqual(expected);
    });
  }
});
