// Non-Claude clients (OpenAI / Responses / Gemini) only receive reasoning text, so the
// signed thinking Anthropic issued is lost on the next tool turn. claudeThinkingStore keeps
// it server-side (bound to provider + model + connection) and prepareClaudeRequest puts it
// back; a 400 on a restored block triggers one resend without it.
import { describe, it, expect, beforeEach, beforeAll, afterAll, vi } from "vitest";
import { getAdapter } from "../../src/lib/db/driver.js";

const tempDir = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-thinking-"));
  vi.stubEnv("DATA_DIR", dir);
  vi.stubGlobal("_dbAdapter", undefined);
  return dir;
});
let db;
beforeAll(async () => {
  const { DATA_DIR } = await import("../../src/lib/dataDir.js");
  expect(DATA_DIR).toBe(tempDir);
  db = await getAdapter();
});
afterAll(async () => {
  db?.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  const fs = await import("node:fs");
  fs.rmSync(tempDir, { recursive: true, force: true });
});
const clearClaudeThinkingStore = () => { db.run("DELETE FROM thinkingCache"); };
const getClaudeThinkingStoreSize = () => db.get("SELECT COUNT(*) AS n FROM thinkingCache WHERE kind = 'claude-turn'").n;

import {
  storeClaudeThinking, restoreClaudeThinking, buildThinkingRecoveryBody, claudeSignatureMatch,
} from "../../open-sse/services/claudeThinkingStore.js";
import { prepareClaudeRequest, normalizeClaudePassthrough } from "../../open-sse/translator/formats/claude.js";
import { DefaultExecutor } from "../../open-sse/executors/default.js";
import { ClaudeExecutor } from "../../open-sse/executors/claude.js";
import { isValidClaudeSignature } from "../../open-sse/utils/claudeSignature.js";

// Minimal structurally valid CAQS (envelope v4) signature: 08 04 | 12 <container> | 18 01.
function caqsSignature(seed = 1) {
  const bytes = (field, payload) => [(field << 3) | 2, payload.length, ...payload];
  const kind = [...Buffer.from("thinking")];
  const channel = [0x08, 16, 0x18, 2, 0x38, 1, ...bytes(8, kind)];
  const container = [...bytes(1, channel), ...bytes(5, Array(32).fill(seed))];
  return Buffer.from([0x08, 4, ...bytes(2, container), 0x18, 1]).toString("base64");
}

const BINDING = { provider: "claude", model: "claude-opus-5-5", connectionId: "conn-a", sessionKey: "thread-a" };
const SIG = caqsSignature(1);
const turn = (sig = SIG) => [
  { type: "thinking", thinking: "", signature: sig },
  { type: "tool_use", id: "toolu_1", name: "get_time", input: {} },
];

describe("claudeThinkingStore", () => {
  beforeEach(() => clearClaudeThinkingStore());

  it("fixture signature passes the CAQS validator", () => {
    expect(isValidClaudeSignature(SIG)).toBe(true);
  });

  it("restores a turn for the same provider + model + connection", () => {
    expect(storeClaudeThinking({ content: turn(), ...BINDING })).toBe(true);
    const segments = restoreClaudeThinking({ toolUseIds: ["toolu_1"], ...BINDING });
    expect(segments).toEqual([{ toolUseId: "toolu_1", blocks: [{ type: "thinking", thinking: "", signature: SIG }] }]);
  });

  it("matches dated / suffixed model names", () => {
    storeClaudeThinking({ content: turn(), ...BINDING, model: "claude-opus-5-5-20261101" });
    expect(restoreClaudeThinking({ toolUseIds: ["toolu_1"], ...BINDING, model: "claude-opus-5-5[1m]" })).not.toBeNull();
  });

  it("restores nothing for another connection, model or provider", () => {
    storeClaudeThinking({ content: turn(), ...BINDING });
    expect(restoreClaudeThinking({ toolUseIds: ["toolu_1"], ...BINDING, connectionId: "conn-b" })).toBeNull();
    expect(restoreClaudeThinking({ toolUseIds: ["toolu_1"], ...BINDING, model: "claude-sonnet-5-5" })).toBeNull();
    expect(restoreClaudeThinking({ toolUseIds: ["toolu_1"], ...BINDING, provider: "anthropic-compatible-x" })).toBeNull();
  });

  it("refuses to store without a connection, unsigned blocks or thinking after the last tool_use", () => {
    expect(storeClaudeThinking({ content: turn(), ...BINDING, connectionId: "" })).toBe(false);
    expect(storeClaudeThinking({ content: [{ type: "thinking", thinking: "x" }, turn()[1]], ...BINDING })).toBe(false);
    expect(storeClaudeThinking({ content: [turn()[1], turn()[0]], ...BINDING })).toBe(false);
    expect(getClaudeThinkingStoreSize()).toBe(0);
  });
});

describe("prepareClaudeRequest restores stored thinking (OpenAI client → claude)", () => {
  beforeEach(() => clearClaudeThinkingStore());

  const request = () => ({
    model: "claude-opus-5-5",
    max_tokens: 1024,
    thinking: { type: "adaptive" },
    messages: [
      { role: "user", content: "what time is it" },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "get_time", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "12:00" }] },
    ],
  });

  it("puts the signed block back before its tool_use", () => {
    storeClaudeThinking({ content: turn(), ...BINDING });
    const out = prepareClaudeRequest(request(), "claude", null, "conn-a", null, null, BINDING);
    const asst = out.messages.find((m) => m.role === "assistant");
    expect(asst.content.map((b) => b.type)).toEqual(["thinking", "tool_use"]);
    expect(asst.content[0].signature).toBe(SIG);
  });

  it("leaves the turn alone on another connection", () => {
    storeClaudeThinking({ content: turn(), ...BINDING });
    const out = prepareClaudeRequest(request(), "claude", null, "conn-b", null, null, { ...BINDING, connectionId: "conn-b" });
    const asst = out.messages.find((m) => m.role === "assistant");
    expect(asst.content.some((b) => b.type === "thinking")).toBe(false);
  });
});

describe("ClaudeExecutor captures and recovers signed thinking", () => {
  beforeEach(() => { clearClaudeThinkingStore(); vi.restoreAllMocks(); });

  const sse = (events) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
  const streamEvents = [
    { type: "message_start", message: { id: "m1", model: "claude-opus-5-5" } },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: SIG } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "get_time", input: {} } },
    { type: "content_block_stop", index: 1 },
    { type: "message_stop" },
  ];
  const args = (extra = {}) => ({ model: "claude-opus-5-5", body: { messages: [] }, stream: true, credentials: { connectionId: "conn-a" }, claudeBinding: BINDING, ...extra });
  const flush = () => new Promise((r) => setTimeout(r, 20));

  it("stores thinking from an SSE response without changing what the client reads", async () => {
    const body = sse(streamEvents);
    vi.spyOn(DefaultExecutor.prototype, "execute").mockResolvedValue({ response: new Response(body, { headers: { "content-type": "text/event-stream" } }) });
    const { response } = await new ClaudeExecutor().execute(args());
    expect(await response.text()).toBe(body);
    await flush();
    expect(restoreClaudeThinking({ toolUseIds: ["toolu_1"], ...BINDING })?.[0].blocks[0].signature).toBe(SIG);
  });

  it("stores thinking from a JSON response", async () => {
    const json = { model: "claude-opus-5-5", content: turn() };
    vi.spyOn(DefaultExecutor.prototype, "execute").mockResolvedValue({ response: new Response(JSON.stringify(json), { headers: { "content-type": "application/json" } }) });
    await (await new ClaudeExecutor().execute(args({ stream: false }))).response.text();
    await flush();
    expect(restoreClaudeThinking({ toolUseIds: ["toolu_1"], ...BINDING })).not.toBeNull();
  });

  it("skips capture for Claude Code (it replays its own thinking)", async () => {
    vi.spyOn(DefaultExecutor.prototype, "execute").mockResolvedValue({ response: new Response(sse(streamEvents), { headers: { "content-type": "text/event-stream" } }) });
    await (await new ClaudeExecutor().execute(args({ clientTool: "claude" }))).response.text();
    await flush();
    expect(getClaudeThinkingStoreSize()).toBe(0);
  });

  it("resends once without restored blocks when Anthropic rejects them", async () => {
    storeClaudeThinking({ content: turn(), ...BINDING });
    const rejected = new Response(JSON.stringify({ error: { message: "messages.1.content.0: Invalid `signature` in `thinking` block" } }), { status: 400 });
    const spy = vi.spyOn(DefaultExecutor.prototype, "execute")
      .mockResolvedValueOnce({ response: rejected })
      .mockResolvedValueOnce({ response: new Response("{}", { headers: { "content-type": "application/json" } }) });
    const body = { messages: [{ role: "user", content: "hi" }, { role: "assistant", content: turn() }] };
    const { response } = await new ClaudeExecutor().execute(args({ body }));
    expect(response.status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[1][0].body.messages[1].content.map((b) => b.type)).toEqual(["tool_use"]);
  });
});

describe("buildThinkingRecoveryBody", () => {
  beforeEach(() => clearClaudeThinkingStore());

  const rejection = (message) => new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } }), { status: 400 });
  const body = () => ({ model: "claude-opus-5-5", messages: [{ role: "user", content: "hi" }, { role: "assistant", content: turn() }] });

  it("drops restored blocks and forgets them on a signature rejection", async () => {
    storeClaudeThinking({ content: turn(), ...BINDING });
    const out = await buildThinkingRecoveryBody(rejection("messages.1.content.0: Invalid `signature` in `thinking` block"), body(), BINDING);
    expect(out.messages[1].content.map((b) => b.type)).toEqual(["tool_use"]);
    expect(getClaudeThinkingStoreSize()).toBe(0);
  });

  it("ignores other 400s and blocks the store did not restore", async () => {
    storeClaudeThinking({ content: turn(), ...BINDING });
    expect(await buildThinkingRecoveryBody(rejection("max_tokens: too large"), body(), BINDING)).toBeNull();
    const foreign = { ...body(), messages: [{ role: "assistant", content: turn(caqsSignature(2)) }] };
    expect(await buildThinkingRecoveryBody(rejection("Invalid `signature` in `thinking` block"), foreign, BINDING)).toBeNull();
  });
});

// A future signature format the validator does not know must still replay when Anthropic
// issued it through this gateway (Claude Code replays its own history, no store involved).
describe("signatures seen from Anthropic are kept whatever their format", () => {
  beforeEach(() => clearClaudeThinkingStore());

  const FUTURE_SIG = "Zfuture-format-signature-0123456789";
  const passthroughBody = () => ({
    model: "claude-opus-5-5",
    thinking: { type: "adaptive" },
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: [{ type: "thinking", thinking: "", signature: FUTURE_SIG }, { type: "tool_use", id: "toolu_9", name: "Bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_9", content: "ok" }] },
    ],
  });
  const kinds = (body) => body.messages[1].content.map((b) => b.type);

  it("drops an unknown-format signature it never saw", () => {
    expect(kinds(normalizeClaudePassthrough(passthroughBody(), "claude-opus-5-5", "claude", BINDING))).toEqual(["tool_use"]);
  });

  it("keeps it once Anthropic issued it for the same provider + model", () => {
    storeClaudeThinking({ ...BINDING, content: [{ type: "thinking", signature: FUTURE_SIG }], model: "claude-opus-5-5-20261101" }, false);
    expect(claudeSignatureMatch(FUTURE_SIG, BINDING)).toBe(true);
    expect(kinds(normalizeClaudePassthrough(passthroughBody(), "claude-opus-5-5", "claude", BINDING))).toEqual(["thinking", "tool_use"]);
    const prepared = prepareClaudeRequest(passthroughBody(), "claude", null, "conn-a", null, null, BINDING);
    expect(prepared.messages.find((m) => m.role === "assistant").content[0].signature).toBe(FUTURE_SIG);
  });

  it("does not trust it for another model or provider", () => {
    storeClaudeThinking({ ...BINDING, content: [{ type: "thinking", signature: FUTURE_SIG }] }, false);
    expect(claudeSignatureMatch(FUTURE_SIG, { ...BINDING, model: "claude-sonnet-5-5" })).toBe(false);
    expect(claudeSignatureMatch(FUTURE_SIG, { ...BINDING, provider: "anthropic" })).toBe(false);
  });

  it("ClaudeExecutor remembers signatures for Claude Code without storing blocks", async () => {
    const events = [
      { type: "message_start", message: { id: "m1", model: "claude-opus-5-5" } },
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: FUTURE_SIG } },
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_9", name: "Bash", input: {} } },
      { type: "message_stop" },
    ];
    const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
    vi.spyOn(DefaultExecutor.prototype, "execute").mockResolvedValue({ response: new Response(body, { headers: { "content-type": "text/event-stream" } }) });
    await (await new ClaudeExecutor().execute({ model: "claude-opus-5-5", body: { messages: [] }, stream: true, credentials: { connectionId: "conn-a" }, claudeBinding: BINDING, clientTool: "claude" })).response.text();
    await new Promise((r) => setTimeout(r, 20));
    vi.restoreAllMocks();
    expect(claudeSignatureMatch(FUTURE_SIG, BINDING)).toBe(true);
    expect(getClaudeThinkingStoreSize()).toBe(0);
  });
});
