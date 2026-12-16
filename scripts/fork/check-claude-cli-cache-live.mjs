/**
 * What does the prompt cache actually do, end to end, with the real API?
 *
 *   node scripts/fork/check-claude-cli-cache-live.mjs --live
 *
 * SPENDS SUBSCRIPTION USAGE: 4 arms x 3 turns of haiku on the host's own Claude
 * login (whatever `claude` would use from this shell), each turn one short
 * sentence, over a first user message of about 10k tokens. Nothing is run without
 * --live. No 9Router connection is touched; there is no server — this drives
 * ClaudeCliExecutor.execute() directly, as check-claude-cli-ack-replay.mjs does,
 * but against api.anthropic.com instead of a stand-in.
 *
 * The number that matters is what the API reports back per turn: tokens read from
 * cache, written to cache, and processed uncached (the CLI's own usage block, which
 * the executor logs as `cache_read=… cache_create=… input=…`). Request bodies being
 * well-formed is not the same thing as a cache hit; this is the check that tells
 * them apart.
 *
 * Arms (each with its own system prompt, so one arm never reads another's cache):
 *   control   history written all at once, as before the frame-by-frame feed
 *   default   frame by frame, one working directory, one session id per conversation
 *   relay     default, plus the cache relay moving the marker onto a recurring block
 *   session   the --resume session cache (CLI_CLAUDE_SESSION_CACHE=1)
 *
 * The session arm leaves transcripts under the host's config directory while it
 * runs; they are removed before exit and the count left behind is printed.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { ClaudeCliExecutor, resolveClaudeBin } from "../../open-sse/executors/claude-cli.js";
import { sessionConfigDir, sharedSessionRegistry } from "../../open-sse/executors/claudeCliSessions.js";

if (!process.argv.includes("--live")) {
  console.log("This spends subscription usage (4 arms x 3 turns, haiku, host login). Re-run with --live.");
  process.exit(0);
}
const bin = process.env.CLI_CLAUDE_BIN || resolveClaudeBin();
process.env.CLI_CLAUDE_BIN = bin;
delete process.env.CLI_CLAUDE_UPSTREAM_OVERRIDE; // never a stand-in here

// A null value means "not set at all", which is how the shipped defaults are exercised.
const ALL_ARMS = [
  { name: "control", env: { CLI_CLAUDE_ACK_REPLAY: "0", CLI_CLAUDE_CACHE_RELAY: "0", CLI_CLAUDE_SESSION_CACHE: "0" } },
  { name: "default", env: { CLI_CLAUDE_ACK_REPLAY: "1", CLI_CLAUDE_CACHE_RELAY: "0", CLI_CLAUDE_SESSION_CACHE: "0" } },
  { name: "relay", env: { CLI_CLAUDE_ACK_REPLAY: "1", CLI_CLAUDE_CACHE_RELAY: "1", CLI_CLAUDE_SESSION_CACHE: "0" } },
  { name: "session", env: { CLI_CLAUDE_ACK_REPLAY: "1", CLI_CLAUDE_CACHE_RELAY: "0", CLI_CLAUDE_SESSION_CACHE: "1" } },
  // The session cache (the default) and the relay together: a chat resumes, a tool loop is relayed.
  { name: "both", env: { CLI_CLAUDE_ACK_REPLAY: null, CLI_CLAUDE_CACHE_RELAY: "1", CLI_CLAUDE_SESSION_CACHE: null } },
  // None of the three set: whatever a fresh deployment does with no configuration.
  { name: "shipped", env: { CLI_CLAUDE_ACK_REPLAY: null, CLI_CLAUDE_CACHE_RELAY: null, CLI_CLAUDE_SESSION_CACHE: null } },
];
// `--only shipped` runs one arm (3 requests); without it every arm runs.
const onlyAt = process.argv.indexOf("--only");
const only = onlyAt >= 0 ? new Set(String(process.argv[onlyAt + 1] || "").split(",")) : null;
const ARMS = only ? ALL_ARMS.filter((a) => only.has(a.name)) : ALL_ARMS.filter((a) => a.name !== "shipped");
const setEnv = (env) => { for (const [k, v] of Object.entries(env)) { if (v === null) delete process.env[k]; else process.env[k] = v; } };
const QUESTIONS = ["What is the capital of France?", "And of Japan?", "And of Korea?"];

const factLines = Array.from({ length: 400 }, (_, i) => `Reference fact ${i}: the ${i % 7 === 0 ? "blue" : "green"} marker is filed under shelf ${(i * 13) % 997}.`);
// The bulk goes in the FIRST USER MESSAGE, not the system prompt. A client's long history
// is conversation, and conversation is what the cache has to carry from turn to turn: a
// 10k-token system prompt is read back from cache by every arm and drowns out the thing
// being measured (a first version of this check did exactly that and could not tell the
// arms apart).
const systemFor = (arm, nonce) => `You answer in one short sentence. Never use tools. Run ${arm} ${nonce}.`;
const documentFor = (arm, nonce) => `Reference document for run ${arm} ${nonce}:\n${factLines.join("\n")}\n\nQuestion: `;

const hostConfigDir = sessionConfigDir({});
const sessionFiles = () => {
  const projects = path.join(hostConfigDir, "projects");
  let n = 0;
  try {
    for (const d of fs.readdirSync(projects)) {
      if (!/9router-claude/.test(d)) continue;
      n += fs.readdirSync(path.join(projects, d)).filter((f) => /^[0-9a-f-]{36}\.jsonl$/.test(f)).length;
    }
  } catch { /* no projects dir */ }
  return n;
};

async function turn(messages, tools = null) {
  const lines = [];
  const started = Date.now();
  const out = await new ClaudeCliExecutor().execute({
    model: "claude-cli-haiku",
    body: { messages, stream: true, ...(tools ? { tools } : {}) },
    credentials: { providerSpecificData: {} }, // the host's own login
    log: { info: (_tag, line) => lines.push(String(line)) },
  });
  if (out.response.status !== 200) return { status: out.response.status, lines };
  const raw = await out.response.text();
  const chunks = raw.split("\n").filter((l) => l.startsWith("data: {")).map((l) => { try { return JSON.parse(l.slice(6)); } catch { return {}; } });
  const content = chunks.map((c) => c.choices?.[0]?.delta?.content || "").join("");
  // A proposed call arrives whole in one chunk.
  const toolCalls = chunks.flatMap((c) => c.choices?.[0]?.delta?.tool_calls || []).filter((t) => t?.function?.name);
  // The cache line is logged when the child exits, a moment after the answer.
  const deadline = Date.now() + 20000;
  const seen = () => lines.map((l) => /cache_read=(\d+) cache_create=(\d+) input=(\d+)/.exec(l)).find(Boolean);
  while (!seen() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
  const m = seen();
  return {
    status: 200, content: content.trim(), toolCalls, lines, ms: Date.now() - started,
    read: m ? Number(m[1]) : null, create: m ? Number(m[2]) : null, input: m ? Number(m[3]) : null,
    mode: (lines.map((l) => /session=(\w+)/.exec(l)).find(Boolean) || [])[1] || null,
    relay: lines.some((l) => /cache relay \{/.test(l)) ? (lines.find((l) => /cache relay \{/.test(l)) || "").replace(/^.*cache relay /, "") : null,
  };
}

const rows = [];
const before = sessionFiles();
console.log(`CLI: ${bin}`);
console.log(`host config dir: ${hostConfigDir} (session transcripts there before: ${before})`);

for (const arm of ARMS) {
  setEnv(arm.env);
  globalThis.__claudeCliSessions = undefined;
  const nonce = crypto.randomBytes(4).toString("hex");
  const system = { role: "system", content: systemFor(arm.name, nonce) };
  const messages = [system];
  for (let i = 0; i < QUESTIONS.length; i += 1) {
    messages.push({ role: "user", content: (i === 0 ? documentFor(arm.name, nonce) : "") + QUESTIONS[i] });
    const r = await turn(messages);
    if (r.status !== 200) {
      console.log(`  ${arm.name} turn ${i + 1}: HTTP ${r.status} — stopping. ${r.lines.slice(-2).join(" | ")}`);
      process.exitCode = 1;
      break;
    }
    rows.push({ arm: arm.name, turn: i + 1, ...r });
    console.log(`  ${arm.name.padEnd(8)} turn ${i + 1}: read ${String(r.read).padStart(6)}  write ${String(r.create).padStart(6)}  uncached ${String(r.input).padStart(6)}`
      + `  ${r.mode ? `session=${r.mode} ` : ""}${r.relay ? `relay=${r.relay} ` : ""}(${r.ms} ms) "${r.content.slice(0, 40)}"`);
    messages.push({ role: "assistant", content: r.content });
  }
}

// ── An agent loop: turns that end in a tool call ───────────────────────────
// `--only tools`. The session cache does not continue a turn that ended in a tool call, and
// an agent (Hermes, Claude Code, Cursor) spends most of its turns that way, so text-only
// turns say little about it. Four requests per arm: a call, its result, a second call,
// its result.
const WEATHER = { type: "function", function: { name: "get_weather", description: "Current weather for a city", parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } } };
const TOOL_ARMS = [
  { name: "tools-shipped", env: { CLI_CLAUDE_ACK_REPLAY: null, CLI_CLAUDE_CACHE_RELAY: null, CLI_CLAUDE_SESSION_CACHE: null } },
  { name: "tools-nosession", env: { CLI_CLAUDE_ACK_REPLAY: "1", CLI_CLAUDE_CACHE_RELAY: "0", CLI_CLAUDE_SESSION_CACHE: "0" } },
  { name: "tools-relay", env: { CLI_CLAUDE_ACK_REPLAY: "1", CLI_CLAUDE_CACHE_RELAY: "1", CLI_CLAUDE_SESSION_CACHE: "0" } },
  { name: "tools-both", env: { CLI_CLAUDE_ACK_REPLAY: null, CLI_CLAUDE_CACHE_RELAY: "1", CLI_CLAUDE_SESSION_CACHE: null } },
  // Eight turns, so the loop meets the model's text answer and the user's next question —
  // the session path and the stateless path alternate, which four turns of results never do.
  // (the history is scripted: after every second tool result the client adds a text answer and a new question)
  { name: "tools-mixed", turns: 8, env: { CLI_CLAUDE_ACK_REPLAY: null, CLI_CLAUDE_CACHE_RELAY: "1", CLI_CLAUDE_SESSION_CACHE: null } },
  { name: "tools-mixed-shipped", turns: 8, env: { CLI_CLAUDE_ACK_REPLAY: null, CLI_CLAUDE_CACHE_RELAY: null, CLI_CLAUDE_SESSION_CACHE: null } },
];
const toolRows = [];
// `--only tools` runs every tool arm; `--only tools-both` just that one.
const toolArms = only ? TOOL_ARMS.filter((a) => only.has("tools") || only.has(a.name)) : [];
if (toolArms.length) {
  for (const arm of toolArms) {
    setEnv(arm.env);
    globalThis.__claudeCliSessions = undefined;
    const nonce = crypto.randomBytes(4).toString("hex");
    const messages = [
      { role: "system", content: `Answer briefly. Use the get_weather tool whenever asked about weather. Run ${arm.name} ${nonce}.` },
      { role: "user", content: `${documentFor(arm.name, nonce)}What is the weather in Seoul? Call the get_weather tool.` },
    ];
    for (let i = 0; i < (arm.turns || 4); i += 1) {
      const r = await turn(messages, [WEATHER]);
      if (r.status !== 200) {
        console.log(`  ${arm.name} turn ${i + 1}: HTTP ${r.status} — stopping. ${r.lines.slice(-2).join(" | ")}`);
        process.exitCode = 1;
        break;
      }
      const call = r.toolCalls[0];
      toolRows.push({ arm: arm.name, turn: i + 1, ...r, ended: call ? "tool call" : "text" });
      console.log(`  ${arm.name.padEnd(15)} turn ${i + 1}: read ${String(r.read).padStart(6)}  write ${String(r.create).padStart(6)}  uncached ${String(r.input).padStart(6)}`
        + `  ended in ${call ? "a tool call" : "text       "} ${r.mode ? `session=${r.mode} ` : ""}${r.relay ? `forwarded=${(/"forwarded":(\d+)/.exec(r.relay) || [])[1]} pinned=${(/"pinned":(\d+)/.exec(r.relay) || [])[1]} ` : ""}(${r.ms} ms)`);
      if (call) {
        messages.push({ role: "assistant", content: null, tool_calls: [{ id: call.id, type: "function", function: { name: call.function.name, arguments: call.function.arguments } }] });
        messages.push({ role: "tool", tool_call_id: call.id, content: i === 0 ? "Sunny, 21C" : "Rainy, 17C" });
        if (arm.turns && i % 2 === 1) {
          // The client's own history, whatever the model would have said: a text answer and
          // the user's next question, so the next request is a user turn over a history that
          // holds tool calls — the session path — between two tool-result requests.
          messages.push({ role: "assistant", content: "It is rainy, 17C." });
          messages.push({ role: "user", content: "And the next city? Call the get_weather tool." });
        }
      } else {
        // The model answered in text, so the next turn is the user's, as in a real session.
        messages.push({ role: "assistant", content: r.content });
        messages.push({ role: "user", content: "And in Busan? Call the get_weather tool." });
      }
    }
  }
  console.log("\nshare read from cache, per turn of the tool loop:");
  const maxTurns = Math.max(...toolArms.map((a) => a.turns || 4));
  console.log(`  arm                      ${Array.from({ length: maxTurns }, (_, i) => `turn ${i + 1}`.padEnd(8)).join("")}`);
  for (const arm of toolArms) {
    const cells = Array.from({ length: arm.turns || 4 }, (_, k) => k + 1).map((turnNo) => {
      const r = toolRows.find((x) => x.arm === arm.name && x.turn === turnNo);
      if (!r || r.read == null) return "n/a".padEnd(8);
      return `${((r.read / (r.read + r.create + r.input)) * 100).toFixed(1)}%${r.ended === "text" ? "t" : ""}`.padEnd(8);
    });
    console.log(`  ${arm.name.padEnd(24)} ${cells.join("")}`);
  }
}

// Whatever the session arm wrote is removed, then counted.
try { sharedSessionRegistry().disable("measurement finished"); } catch { /* none */ }
await new Promise((r) => setTimeout(r, 1500));
console.log(`\nsession transcripts left under the host config dir: ${sessionFiles()} (was ${before})`);

console.log("\nshare of the prompt read back from cache, per turn (read / (read + write + uncached)):");
console.log("  arm       turn 1   turn 2   turn 3");
for (const arm of ARMS) {
  const cells = [1, 2, 3].map((t) => {
    const r = rows.find((x) => x.arm === arm.name && x.turn === t);
    if (!r || r.read == null) return "   n/a ";
    const total = r.read + r.create + r.input;
    return `${((r.read / total) * 100).toFixed(1).padStart(5)}% `;
  });
  console.log(`  ${arm.name.padEnd(9)} ${cells.join("  ")}`);
}
