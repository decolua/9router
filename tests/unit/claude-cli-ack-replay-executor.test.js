import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ClaudeCliExecutor, __testables } from "open-sse/executors/claude-cli.js";
import { resetRateLimitWindows } from "open-sse/executors/claudeCliRateLimits.js";

/**
 * A replayed conversation reaches the CLI one acknowledged frame at a time.
 *
 * The stand-in `claude` logs, in order, every frame it receives and every
 * acknowledgment it sends, so what is pinned here is the order itself: the next
 * frame must not arrive before the acknowledgment of the one before it. The real
 * binary's behaviour (the history lands in the request in the right order) is
 * measured by scripts/fork/check-claude-cli-ack-replay.mjs.
 */

const STAND_IN = `#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const dir = path.dirname(process.argv[1]);
const log = (o) => fs.appendFileSync(path.join(dir, "order.jsonl"), JSON.stringify(o) + "\\n");
let mode = "";
try { mode = fs.readFileSync(path.join(dir, "mode.txt"), "utf8").trim(); } catch {}
const say = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
log({ ev: "cwd", cwd: process.cwd() });
let pending = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  pending += d;
  let i;
  while ((i = pending.indexOf("\\n")) >= 0) {
    const line = pending.slice(0, i);
    pending = pending.slice(i + 1);
    if (!line.trim()) continue;
    const frame = JSON.parse(line);
    log({ ev: "frame", type: frame.type, history: frame.shouldQuery === false });
    if (frame.shouldQuery === false && mode !== "silent") {
      // A little later than the next write would be if the frames were not held back.
      setTimeout(() => {
        log({ ev: "ack" });
        say({ type: "result", subtype: "success", is_error: false, num_turns: 0, result: "" });
      }, 120);
    }
  }
});
process.stdin.on("end", () => {
  log({ ev: "end" });
  if (mode === "quota") {
    say({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: Math.floor(Date.now() / 1000) + 3600, rateLimitType: "five_hour" } });
    say({ type: "result", subtype: "success", is_error: true, num_turns: 1, result: "You've hit your limit" });
    return;
  }
  say({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "answer" } } });
  say({ type: "result", subtype: "success", is_error: false, num_turns: 1, stop_reason: "end_turn", result: "answer", usage: { input_tokens: 5, output_tokens: 2 } });
});
`;

let root;
let binDir;
let configDir;
const saved = {};
const ENV = ["CLI_CLAUDE_BIN", "CLI_CLAUDE_SESSION_CACHE", "CLI_CLAUDE_CACHE_RELAY", "CLI_CLAUDE_ACK_REPLAY", "CLI_CLAUDE_ACK_TIMEOUT_MS"];

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "9r-ack-exec-"));
  binDir = path.join(root, "bin");
  configDir = path.join(root, "config");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  const bin = path.join(binDir, "claude");
  fs.writeFileSync(bin, STAND_IN);
  fs.chmodSync(bin, 0o755);
  for (const key of ENV) saved[key] = process.env[key];
});

afterAll(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  process.env.CLI_CLAUDE_BIN = path.join(binDir, "claude");
  process.env.CLI_CLAUDE_SESSION_CACHE = "0";
  process.env.CLI_CLAUDE_CACHE_RELAY = "0";
  delete process.env.CLI_CLAUDE_ACK_REPLAY;
  delete process.env.CLI_CLAUDE_ACK_TIMEOUT_MS;
  globalThis.__claudeCliSessions = undefined;
  __testables.ackBreaker.trips = 0;
  __testables.ackBreaker.until = 0;
  resetRateLimitWindows();
  fs.rmSync(path.join(binDir, "order.jsonl"), { force: true });
  fs.rmSync(path.join(binDir, "mode.txt"), { force: true });
});

afterEach(() => vi.restoreAllMocks());

const mode = (m) => fs.writeFileSync(path.join(binDir, "mode.txt"), m);
const events = () => (fs.existsSync(path.join(binDir, "order.jsonl"))
  ? fs.readFileSync(path.join(binDir, "order.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
  : []);
const order = () => events().filter((e) => e.ev !== "cwd")
  .map((e) => (e.ev === "frame" ? `frame:${e.type}${e.history ? ":history" : ""}` : e.ev));
const cwds = () => events().filter((e) => e.ev === "cwd").map((e) => e.cwd);

const SYSTEM = { role: "system", content: "be brief" };
const TWO_TURNS = [SYSTEM, { role: "user", content: "q1" }, { role: "assistant", content: "a1" }, { role: "user", content: "q2" }];
const THREE_TURNS = [...TWO_TURNS, { role: "assistant", content: "a2" }, { role: "user", content: "q3" }];

async function ask(messages, log = { info() {} }) {
  const executor = new ClaudeCliExecutor();
  const started = Date.now();
  const result = await executor.execute({
    model: "claude-cli-haiku",
    body: { messages, stream: true },
    credentials: { providerSpecificData: { configDir } },
    log,
  });
  const text = result.response.status === 200 ? await result.response.text() : "";
  const content = text.split("\n").filter((l) => l.startsWith("data: {"))
    .map((l) => JSON.parse(l.slice(6))).map((c) => c.choices?.[0]?.delta?.content || "").join("");
  await new Promise((r) => setTimeout(r, 400)); // the stand-in's late acknowledgments, if any
  return { ...result, content, status: result.response.status, took: Date.now() - started };
}

describe("a replayed conversation, fed to the CLI", () => {
  it("sends each frame only after the one before it was acknowledged", async () => {
    const out = await ask(TWO_TURNS);
    expect(out.content).toBe("answer");
    expect(order()).toEqual(["frame:user:history", "ack", "frame:assistant", "frame:user", "end"]);
    expect(out.transformedBody.conversation.feed).toBe("acked");
  });

  it("waits for every history frame of a longer conversation", async () => {
    await ask(THREE_TURNS);
    expect(order()).toEqual([
      "frame:user:history", "ack", "frame:assistant",
      "frame:user:history", "ack", "frame:assistant",
      "frame:user", "end",
    ]);
  });

  it("writes everything at once and closes stdin when CLI_CLAUDE_ACK_REPLAY=0", async () => {
    process.env.CLI_CLAUDE_ACK_REPLAY = "0";
    const out = await ask(TWO_TURNS);
    expect(out.content).toBe("answer");
    expect(order().slice(0, 4)).toEqual(["frame:user:history", "frame:assistant", "frame:user", "end"]);
    expect(out.transformedBody.conversation.feed).toBeUndefined();
  });

  it("has nothing to wait for when the conversation is a single question", async () => {
    const out = await ask([SYSTEM, { role: "user", content: "only" }]);
    expect(out.content).toBe("answer");
    expect(order()).toEqual(["frame:user", "end"]);
    expect(out.transformedBody.conversation.feed).toBeUndefined();
  });
});

describe("a CLI that does not acknowledge", () => {
  it("still answers, with the rest sent at once, and says so", async () => {
    mode("silent");
    process.env.CLI_CLAUDE_ACK_TIMEOUT_MS = "300";
    const lines = [];
    const out = await ask(THREE_TURNS, { info: (_tag, msg) => lines.push(msg) });
    expect(out.content).toBe("answer");
    expect(out.took).toBeGreaterThanOrEqual(300);
    expect(order()).toEqual([
      "frame:user:history", "frame:assistant", "frame:user:history", "frame:assistant", "frame:user", "end",
    ]);
    expect(lines.some((l) => /did not acknowledge history frame 1 of 5/.test(l))).toBe(true);
  });

  it("stops waiting for it after a few in a row, instead of adding a timeout to every request", async () => {
    mode("silent");
    process.env.CLI_CLAUDE_ACK_TIMEOUT_MS = "300";
    await ask(TWO_TURNS);
    expect(__testables.ackBreaker.trips).toBe(1);
    const lines = [];
    await ask(TWO_TURNS, { info: (_tag, msg) => lines.push(msg) });
    expect(lines.some((l) => /Frame-by-frame replay is off for 10 min/.test(l))).toBe(true);
    expect(__testables.ackBreaker.until).toBeGreaterThan(Date.now());

    const third = await ask(TWO_TURNS);
    expect(third.transformedBody.conversation.feed).toBeUndefined();   // written whole, no timeout to sit through
    expect(third.took).toBeLessThan(300 + 400);
  });

  it("forgets earlier timeouts once a replay completes normally", async () => {
    mode("silent");
    process.env.CLI_CLAUDE_ACK_TIMEOUT_MS = "300";
    await ask(TWO_TURNS);
    expect(__testables.ackBreaker.trips).toBe(1);
    fs.rmSync(path.join(binDir, "mode.txt"), { force: true });
    await ask(TWO_TURNS);
    expect(__testables.ackBreaker.trips).toBe(0);
  });
});

describe("the directory the CLI runs in", () => {
  // The CLI writes its working directory into the environment message near the top
  // of every request. A directory of its own per request moved the prompt-cache
  // prefix at the second message each time; one directory for the process keeps it.
  it("is the same for every request, and not the request's own temp directory", async () => {
    await ask(TWO_TURNS);
    await ask(THREE_TURNS);
    const [first, second] = cwds();
    expect(first).toBeTruthy();
    expect(second).toBe(first);
    expect(path.basename(first)).toMatch(/^9router-claude-[A-Za-z0-9]+$/);
    expect(path.basename(first)).not.toMatch(/^9router-claude-req-/);
  });

  it("is one directory even when requests run side by side", async () => {
    await Promise.all([ask(TWO_TURNS), ask(THREE_TURNS), ask([SYSTEM, { role: "user", content: "solo" }])]);
    expect(new Set(cwds()).size).toBe(1);
  });
});

describe("the quota verdict", () => {
  it("is still read from the query, not taken from a history acknowledgment", async () => {
    // An acknowledgment arrives first and says nothing about the account. Treated as
    // "no verdict needed", it released the response as a 200 before the CLI had said
    // it was out of quota, which is the 429 a combo uses to move on.
    mode("quota");
    const out = await ask(TWO_TURNS);
    expect(out.status).toBe(429);
  });
});
