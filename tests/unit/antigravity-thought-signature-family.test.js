import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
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
import { reasoningScope, prepareSignedTurns, captureSignedTurns } from "../../open-sse/services/thoughtSignatureStore.js";
import { openaiToAntigravityRequest } from "../../open-sse/translator/request/openai-to-gemini.js";
import { AntigravityExecutor } from "../../open-sse/executors/antigravity.js";
import { proxyAwareFetch } from "../../open-sse/utils/proxyFetch.js";

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: vi.fn(async () => new Response("{}")),
}));

function toolHistory(callId) {
  return {
    messages: [
      { role: "user", content: "list files" },
      { role: "assistant", content: null, tool_calls: [{ id: callId, type: "function", function: { name: "ls", arguments: "{}" } }] },
      { role: "tool", tool_call_id: callId, content: "a.txt" },
    ],
  };
}

function functionCallSignatures(req) {
  return req.request.contents.flatMap((c) => c.parts || []).filter((p) => p.functionCall).map((p) => p.thoughtSignature);
}

const gemini = "gemini-3.8-flash-tiered";
const claude = "claude-opus-4-6-thinking";
const credentials = { _clientSessionId: "client-session", accessToken: "test-token", projectId: "demo-project" };

function prepare(id, model = gemini, options = {}) {
  const history = toolHistory(id);
  if (options.initial) history.messages.length = 1;
  if (options.changed) history.messages[0].content = "other question";
  const scope = reasoningScope({ provider: "antigravity", model, connectionId: "a", credentials,
    headers: { "x-session-id": "client-session" }, body: history, sourceFormat: "openai", targetFormat: "antigravity", ...options });
  const body = openaiToAntigravityRequest(model, history, true, credentials);
  prepareSignedTurns(body, scope);
  return { scope, body };
}

async function record(id, model = gemini, stream = false) {
  const { scope } = prepare(id, model, { initial: true });
  const part = { functionCall: { id, name: "ls", args: {} }, thoughtSignature: `signed-${id}` };
  const chunk = JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [part] }, finishReason: "STOP" }] } });
  const data = stream ? `data: ${chunk}\n\n` : chunk;
  const response = new Response(data, { headers: { "content-type": stream ? "text/event-stream" : "application/json" } });
  expect(await captureSignedTurns(response, scope).text()).toBe(data);
}

describe("antigravity thought signatures are scoped to the full turn", () => {
  it("requires the exact producing model, not just the family", async () => {
    await record("family");
    expect(functionCallSignatures(prepare("family", "gemini-3.7-flash").body)).toEqual([undefined]);
  });

  it("does not restore across connections, sessions, or changed histories", async () => {
    await record("bound");
    for (const opts of [{ connectionId: "b" }, { headers: { "x-session-id": "other" } }, { changed: true }, { accountChanged: true }]) {
      expect(functionCallSignatures(prepare("bound", gemini, opts).body)).toEqual([undefined]);
    }
  });

  it("does not look up legacy unscoped tool ids or invent signatures", async () => {
    await record("legacy");
    expect(functionCallSignatures(prepare("legacy", gemini, { headers: {} }).body)).toEqual([undefined]);
    expect(functionCallSignatures(prepare("other-id").body)).toEqual([undefined]);
  });

  it("records the producing model from the Gemini response stream", async () => {
    await record("stream", claude, true);
    expect(functionCallSignatures(prepare("stream", claude).body)).toEqual(["signed-stream"]);
    expect(functionCallSignatures(prepare("stream", gemini).body)).toEqual([undefined]);
  });

  it("switching Claude to Gemini does not send Claude's signature", async () => {
    await record("from-claude", claude);
    expect(functionCallSignatures(prepare("from-claude").body)).toEqual([undefined]);
  });

  it("switching Gemini to Claude does not send Gemini's signature", async () => {
    await record("from-gemini");
    expect(functionCallSignatures(prepare("from-gemini", claude).body)).toEqual([undefined]);
  });

  it("reuses the cached signature for a matching call", async () => {
    await record("same");
    expect(functionCallSignatures(prepare("same").body)).toEqual(["signed-same"]);
    db.run("DELETE FROM thinkingCache");
    expect(functionCallSignatures(prepare("same").body)).toEqual([undefined]);
  });

  it("restores from encrypted SQLite before dispatch", async () => {
    const model = "gemini-4-hydrogen";
    await record("cold", model);
    const { body } = prepare("cold", model);
    expect(JSON.stringify(db.all("SELECT * FROM thinkingCache"))).not.toContain("signed-cold");
    await new AntigravityExecutor().execute({ model, body, stream: true, credentials });
    const request = JSON.parse(proxyAwareFetch.mock.lastCall[1].body);
    expect(functionCallSignatures(request)).toEqual(["signed-cold"]);
  });
});
