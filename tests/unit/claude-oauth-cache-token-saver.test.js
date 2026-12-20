import { describe, it, expect, vi, beforeEach } from "vitest";
import { prepareClaudeRequest, anchorClaudeCache } from "../../open-sse/translator/formats/claude.js";
import { cloakClaudeTools, finalizeClaudeRequest } from "../../open-sse/utils/claudeCloaking.js";
import { injectCaveman } from "../../open-sse/rtk/caveman.js";
import { injectPonytail } from "../../open-sse/rtk/ponytail.js";
import { compressMessages } from "../../open-sse/rtk/index.js";
import { CLAUDE_SYSTEM_PROMPT } from "../../open-sse/config/appConstants.js";
import { translateRequest } from "../../open-sse/translator/index.js";

const { executeMock } = vi.hoisted(() => ({
  executeMock: vi.fn(),
}));

vi.mock("../../open-sse/executors/index.js", () => ({
  getExecutor: () => ({
    noAuth: true,
    execute: executeMock,
  }),
}));

vi.mock("../../open-sse/utils/requestLogger.js", () => ({
  createRequestLogger: async () => ({
    logClientRawRequest: vi.fn(),
    logRawRequest: vi.fn(),
    logTargetRequest: vi.fn(),
    logProviderResponse: vi.fn(),
    logConvertedResponse: vi.fn(),
    logError: vi.fn(),
  }),
}));

vi.mock("../../open-sse/utils/stream.js", () => ({
  COLORS: { red: "", reset: "" },
  createPassthroughStreamWithLogger: vi.fn(() => new TransformStream()),
  createSSETransformStreamWithLogger: vi.fn(() => new TransformStream()),
}));

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
}));

const CACHE_1H = { type: "ephemeral", ttl: "1h" };
const OAUTH = { accessToken: "sk-ant-oat-test-token", providerSpecificData: {} };

function makeBuildNoise() {
  const lines = [];
  for (let i = 0; i < 200; i++) lines.push(`   Compiling crate_${i} UNIQUE_PADDING_${i} v0.1.${i}`);
  lines.push("    Finished dev [unoptimized] target(s) in 12.3s");
  return lines.join("\n");
}

function lastCachedTool(tools) {
  return [...(tools || [])].reverse().find((tool) => tool?.cache_control);
}

describe("Claude OAuth cache after cloaking and token savers", () => {
  it("moves the tool cache anchor onto the last decoy after OAuth cloaking", () => {
    const prepared = prepareClaudeRequest({
      model: "claude-sonnet-5-5",
      max_tokens: 1024,
      system: [{ type: "text", text: CLAUDE_SYSTEM_PROMPT }],
      tools: [{ name: "todo_write", description: "write todos", input_schema: { type: "object", properties: {} } }],
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    }, "claude", OAUTH.accessToken, "conn-1");

    expect(prepared.tools.at(-1).cache_control).toEqual(CACHE_1H);

    const { body: cloaked } = cloakClaudeTools(prepared);
    expect(cloaked.tools.length).toBeGreaterThan(prepared.tools.length);
    expect(cloaked.tools.at(-1).cache_control).toBeUndefined();
    expect(lastCachedTool(cloaked.tools)?.name).toBe("todo_write_ide");

    const anchored = anchorClaudeCache(cloaked);
    expect(anchored.tools.at(-1).cache_control).toEqual(CACHE_1H);
    expect(anchored.tools.filter((tool) => tool.cache_control)).toHaveLength(1);
  });

  it("re-pins system cache after Caveman and Ponytail inject past the previous tail", () => {
    const body = {
      system: [
        { type: "text", text: "x-anthropic-billing-header: cc_version=2.1.337;" },
        { type: "text", text: CLAUDE_SYSTEM_PROMPT, cache_control: CACHE_1H },
      ],
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    };

    injectCaveman(body, "claude", "full");
    injectPonytail(body, "claude", "full");

    expect(body.system[1].text).toBe(CLAUDE_SYSTEM_PROMPT);
    expect(body.system.at(-1).cache_control).toBeUndefined();
    expect(body.system.some((block) => /caveman|ACTIVE EVERY RESPONSE/i.test(block.text))).toBe(true);
    expect(body.system.some((block) => /lazy senior developer/i.test(block.text))).toBe(true);

    const anchored = anchorClaudeCache(body);
    expect(anchored.system[0].cache_control).toBeUndefined();
    expect(anchored.system.at(-1).cache_control).toEqual(CACHE_1H);
    expect(anchored.system.filter((block) => block.cache_control)).toHaveLength(1);
  });

  it("promotes a saver-injected string system into a cached block", () => {
    const body = { messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] };
    injectCaveman(body, "claude", "full");
    expect(typeof body.system).toBe("string");

    const anchored = anchorClaudeCache(body);
    expect(Array.isArray(anchored.system)).toBe(true);
    expect(anchored.system.at(-1).cache_control).toEqual(CACHE_1H);
    expect(anchored.system.at(-1).text).toMatch(/ACTIVE EVERY RESPONSE/);
  });

  it("compresses Claude tool_result output with RTK", () => {
    const body = {
      messages: [
        { role: "user", content: [{ type: "text", text: "build" }] },
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "cargo build" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: makeBuildNoise() }] },
      ],
    };
    const stats = compressMessages(body, true);
    expect(stats?.hits?.length).toBeGreaterThan(0);
    expect(body.messages[2].content[0].content).not.toContain("UNIQUE_PADDING_150");
  });

  it("re-anchors and signs the OAuth body after billing and identity injection", () => {
    const body = {
      model: "claude-sonnet-5-5",
      system: "Follow the project instructions.",
      tools: [{ name: "todo_write_ide", description: "d", input_schema: { type: "object", properties: {} } }],
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    };
    injectCaveman(body, "claude", "full");

    const finalized = finalizeClaudeRequest(body, "claude", "claude", OAUTH);
    expect(finalized.system[0].text).toMatch(/^x-anthropic-billing-header:.*cch=[0-9a-f]{5};/);
    expect(finalized.system[0].cache_control).toBeUndefined();
    expect(finalized.system[1].text.startsWith(CLAUDE_SYSTEM_PROMPT)).toBe(true);
    expect(finalized.system.at(-1).cache_control).toEqual(CACHE_1H);
    expect(finalized.tools.at(-1).cache_control).toEqual(CACHE_1H);
  });
});

describe("handleChatCore Claude OAuth translated requests", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    executeMock.mockResolvedValue({
      response: new Response(JSON.stringify({
        id: "msg_test",
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        model: "claude-sonnet-5-5",
        stop_reason: "end_turn",
      }), { status: 200, headers: { "content-type": "application/json" } }),
      url: "https://api.anthropic.com/v1/messages",
      headers: {},
      transformedBody: null,
    });
  });

  it("applies RTK and re-anchors cache after OAuth cloaking and Caveman", async () => {
    const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
    const buildLog = makeBuildNoise();
    const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), line: vi.fn() };

    await handleChatCore({
      body: {
        model: "cc/claude-sonnet-5-5",
        stream: false,
        messages: [
          { role: "system", content: "You are a helpful coding assistant." },
          { role: "user", content: "run cargo build" },
          {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "call_1", type: "function", function: { name: "todo_write", arguments: JSON.stringify({ command: "cargo build" }) } }],
          },
          { role: "tool", tool_call_id: "call_1", content: buildLog },
          { role: "user", content: "summarize" },
        ],
        tools: [{
          type: "function",
          function: { name: "todo_write", description: "write todos", parameters: { type: "object", properties: {} } },
        }],
      },
      modelInfo: { provider: "claude", model: "claude-sonnet-5-5" },
      credentials: OAUTH,
      log,
      connectionId: "claude-oauth-conn",
      rtkEnabled: true,
      cavemanEnabled: true,
      cavemanLevel: "full",
      ponytailEnabled: true,
      ponytailLevel: "full",
      clientRawRequest: {
        endpoint: "/v1/chat/completions",
        body: { model: "cc/claude-sonnet-5-5" },
        headers: { accept: "application/json" },
      },
    });

    expect(executeMock).toHaveBeenCalled();
    const dispatched = executeMock.mock.calls[0][0].body;
    const toolResult = dispatched.messages
      .flatMap((message) => Array.isArray(message.content) ? message.content : [])
      .find((block) => block?.type === "tool_result");

    expect(toolResult?.content).not.toContain("UNIQUE_PADDING_150");
    expect(dispatched.tools.some((tool) => tool.name === "todo_write_ide")).toBe(true);
    expect(dispatched.tools.at(-1).cache_control).toEqual(CACHE_1H);
    expect(dispatched.system[0].text).toMatch(/^x-anthropic-billing-header:/);
    expect(dispatched.system[1].text.startsWith(CLAUDE_SYSTEM_PROMPT)).toBe(true);
    expect(dispatched.system.some((block) => /ACTIVE EVERY RESPONSE/.test(block.text))).toBe(true);
    expect(dispatched.system.some((block) => /lazy senior developer/i.test(block.text))).toBe(true);
    expect(dispatched.system.at(-1).cache_control).toEqual(CACHE_1H);

    const xf = log.line.mock.calls.find((call) => call[1] === "⚙");
    expect(xf, "expected ⚙ saver log").toBeTruthy();
    expect(xf[2]).toContain("RTK:");
    expect(xf[2]).toContain("CAVEMAN:full");
    expect(xf[2]).toContain("PONYTAIL:full");
  });
});

describe("translateRequest Claude OAuth cloaking cache drift", () => {
  it("leaves a stale tool marker until the post-translate re-anchor", () => {
    const translated = translateRequest(
      "openai",
      "claude",
      "claude-sonnet-5-5",
      {
        model: "claude-sonnet-5-5",
        messages: [
          { role: "system", content: "You are a helpful coding assistant." },
          { role: "user", content: "hi" },
        ],
        tools: [{
          type: "function",
          function: { name: "todo_write", description: "write todos", parameters: { type: "object", properties: {} } },
        }],
      },
      false,
      OAUTH,
      "claude",
      null,
      [],
      "conn-1",
      null,
    );

    expect(translated.tools.some((tool) => tool.name === "todo_write_ide")).toBe(true);
    expect(translated.tools.at(-1).name).not.toBe("todo_write_ide");
    expect(lastCachedTool(translated.tools)?.name).toBe("todo_write_ide");
    expect(translated.tools.at(-1).cache_control).toBeUndefined();

    const anchored = anchorClaudeCache(translated);
    expect(anchored.tools.at(-1).cache_control).toEqual(CACHE_1H);
    expect(anchored.tools.filter((tool) => tool.cache_control)).toHaveLength(1);

    const again = translateRequest(
      "openai",
      "claude",
      "claude-sonnet-5-5",
      {
        model: "claude-sonnet-5-5",
        messages: [{ role: "user", content: "hi again" }],
        tools: [{
          type: "function",
          function: { name: "todo_write", description: "write todos", parameters: { type: "object", properties: {} } },
        }],
      },
      false,
      OAUTH,
      "claude",
      null,
      [],
      "conn-1",
      null,
    );
    expect(again.tools.at(-1).cache_control).toBeUndefined();
  });
});
