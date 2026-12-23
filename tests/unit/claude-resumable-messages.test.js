import { describe, expect, it, vi } from "vitest";
import { handleChatCore } from "../../open-sse/handlers/chatCore.js";
import { handleComboChat } from "../../open-sse/services/combo.js";
import { inspectSSELine } from "../../open-sse/services/emptyFailover.js";
import { redactReasoning } from "../../open-sse/utils/requestLogger.js";

const send = vi.hoisted(() => vi.fn());
vi.mock("../../open-sse/utils/proxyFetch.js", async (importOriginal) => ({
  ...await importOriginal(), proxyAwareFetch: send,
}));
vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
}));

const model = "claude-opus-5-6";
const beta = "resumption-2026-10-08";
const token = "fixture-resume";
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), line: vi.fn() };
const prompt = { role: "user", content: "Write a guide" };
const pause = (reason, resumption = { type: "available", token }) => ({
  stop_reason: reason, stop_details: { type: reason, resumption },
});
const frame = (type, fields) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;

async function request(fields, response, headers = { "anthropic-beta": beta }, settings = {}) {
  const body = { model, messages: [structuredClone(prompt)], max_tokens: 512, resumption: { type: "enabled" }, ...fields };
  send.mockResolvedValueOnce(response);
  const result = await handleChatCore({
    body, modelInfo: { provider: "anthropic", model }, sourceFormatOverride: "claude",
    credentials: { apiKey: "fixture" }, connectionId: "test", log,
    clientRawRequest: { endpoint: "/v1/messages", headers, body }, ...settings,
  });
  expect(result.success).toBe(true);
  const [url, init] = send.mock.calls.at(-1);
  expect(url).toBe("https://api.anthropic.com/v1/messages");
  return { sent: { headers: new Headers(init.headers), body: JSON.parse(init.body) }, response: result.response };
}

describe("Anthropic Resumable Messages", () => {
  it("keeps the original parameters and completed assistant blocks across the pause", async () => {
    const content = [{ type: "text", text: "Chapter one" }];
    const incomplete_content = [{ type: "incomplete_text", text: "Chap" }];
    const paused = { id: "msg_1", type: "message", role: "assistant", content, incomplete_content, ...pause("max_tokens") };
    const options = { stream: false, thinking: { type: "adaptive", display: "omitted" }, output_config: { effort: "high" } };
    const first = await request(structuredClone(options), Response.json(paused));
    const data = await first.response.json();
    expect(data).toMatchObject(paused);
    const continued = await request({
      ...structuredClone(options), messages: [structuredClone(prompt), { role: "assistant", content: data.content }],
      max_tokens: 1024, resumption: { type: "enabled", token: data.stop_details.resumption.token },
    }, Response.json({ ...paused, ...pause("end_turn", null) }));
    for (const { sent } of [first, continued]) {
      expect(sent.headers.get("anthropic-beta").split(",")).toContain(beta);
      expect(sent.body.thinking).toEqual(options.thinking);
      expect(sent.body.output_config).toEqual(options.output_config);
    }
    expect(continued.sent.body.messages).toEqual([prompt, { role: "assistant", content }]);
    expect(continued.sent.body.resumption).toEqual({ type: "enabled", token });
    expect(continued.sent.body.max_tokens).toBe(1024);
    expect(continued.sent.body).not.toHaveProperty("incomplete_content");
  });

  it("preserves JSON when the SDK omits stream", async () => {
    const paused = { type: "message", content: [], ...pause("server_timeout") };
    const { sent, response } = await request({}, Response.json(paused));
    expect(sent.headers.get("accept")).not.toBe("text/event-stream");
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toMatchObject(paused);
  });

  it("keeps ordinary Messages requests on the existing path without beta opt-in", async () => {
    const { sent } = await request({ stream: false, resumption: undefined }, Response.json({ type: "message", content: [] }), {});
    expect(sent.body.messages).toEqual([prompt]);
    expect(sent.headers.get("anthropic-beta")).not.toContain(beta);
    expect(sent.body.resumption).toBeUndefined();
  });

  it("recognizes the beta in a list and keeps token savers from rewriting the turn", async () => {
    const headers = { "anthropic-beta": "context-management-2025-06-27, " + beta };
    const { sent } = await request({ stream: false, system: "Keep this prompt" },
      Response.json({ type: "message", content: [] }), headers, { cavemanEnabled: true, cavemanLevel: "full" });
    expect(sent.body.system).toBe("Keep this prompt");
  });

  it("requires the exact beta flag before using the resumable path", async () => {
    const headers = { "anthropic-beta": beta + "-other" };
    const { sent } = await request({ stream: false, messages: [structuredClone(prompt),
      { role: "assistant", content: [{ type: "text", text: "Prefill" }] }] },
    Response.json({ type: "message", content: [] }), headers);
    expect(sent.body.messages.at(-1).content[0]).toHaveProperty("cache_control");
  });

  it("preserves replay markers and incomplete blocks for the SDK", async () => {
    const raw = frame("message_start", { message: { id: "msg_1", role: "assistant", content: [] } })
      + frame("content_block_start", { index: 0, content_block: { type: "text", text: "" } })
      + frame("content_block_delta", { index: 0, replayed: true, delta: { type: "text_delta", text: "Part" } })
      + frame("content_block_stop", { index: 0, incomplete: true })
      + frame("message_delta", { delta: pause("max_tokens") })
      + frame("message_stop", {});
    const upstream = new Response(raw, { headers: { "content-type": "text/event-stream" } });
    const { response } = await request({ stream: true, resumption: { type: "enabled", token } }, upstream);
    const events = (await response.text()).split("\n").filter(line => line.startsWith("data: {"))
      .map(line => JSON.parse(line.slice(6)));
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "content_block_delta", replayed: true }),
      expect.objectContaining({ type: "content_block_stop", incomplete: true }),
      expect.objectContaining({ type: "message_delta", delta: pause("max_tokens") }),
    ]));
  });

  it.each(["max_tokens", "server_timeout", "pause_turn"])("keeps a token-only %s stream on the first combo member", async reason => {
    const raw = frame("message_start", { message: { id: "msg_1", role: "assistant", content: [] } })
      + frame("message_delta", { delta: pause(reason), usage: { output_tokens: 1 } })
      + frame("message_stop", {});
    const handleSingleModel = vi.fn(async () => {
      const upstream = new Response(raw, { headers: { "content-type": "text/event-stream" } });
      return (await request({ stream: true }, upstream)).response;
    });
    const result = await handleComboChat({
      body: { messages: [prompt], stream: true }, models: [`anthropic/${model}`, "anthropic/other"],
      handleSingleModel, log, comboName: "resume", comboStrategy: "fallback",
    });
    expect(await result.text()).toContain(token);
    expect(handleSingleModel).toHaveBeenCalledTimes(1);
  });

  it.each([{ type: "unavailable" }, { type: "available", token: "" }, { type: "available", token: " " }, { type: "available", token: 42 }])(
    "keeps ordinary empty response handling for %j", resumption => {
      const line = JSON.stringify({ type: "message_delta", delta: pause("max_tokens", resumption) });
      expect(inspectSSELine("data: " + line).content).toBe(false);
    });

  it("redacts request and response tokens in logs without mutating the payload", () => {
    const request = { resumption: { type: "enabled", token } };
    const delta = pause("max_tokens");
    const safe = JSON.stringify({ request, delta, tool: { token: "unrelated" } }, redactReasoning);
    expect(safe).not.toContain(token);
    expect(safe).toContain("unrelated");
    expect(request.resumption.token).toBe(token);
    expect(delta.stop_details.resumption.token).toBe(token);
  });
});
