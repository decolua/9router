/**
 * What does the real `claude` do with a replayed conversation, through the executor?
 *
 *   node scripts/fork/check-claude-cli-ack-replay.mjs
 *
 * Drives ClaudeCliExecutor.execute() with the real binary, pointed at a local
 * stand-in for the API (lib/fake-anthropic.mjs) through CLI_CLAUDE_UPSTREAM_OVERRIDE,
 * and reads the bodies the CLI sends. Nothing reaches Anthropic and no account is
 * used: the credential is a made-up token, the config directory is a temp one.
 *
 * It answers the questions the frame-by-frame replay (claudeCliAckFeed.js) rests on:
 *   - is the history in the request in the order the client sent it?
 *   - does the request repeat the previous one up to the new turn (what a prompt
 *     cache needs), or does something earlier move?
 *   - does that hold for tool calls, for a query that is a tool result, and for a
 *     long history?
 *   - can a request still make the CLI read a file it merely names with @path?
 *
 * Measured on Claude Code 2.1.333 (Windows). The marker behaviour in particular is
 * version-sensitive; the image ships whichever CLAUDE_CODE_VERSION its Dockerfile
 * pins, so run this against that binary (CLI_CLAUDE_BIN) when it moves.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ClaudeCliExecutor, resolveClaudeBin } from "../../open-sse/executors/claude-cli.js";
import { startFakeAnthropic } from "./lib/fake-anthropic.mjs";
import { diffPrefix, formatDiff } from "./lib/diff-prompt-prefix.mjs";

const bin = process.env.CLI_CLAUDE_BIN || resolveClaudeBin();
if (!bin) { console.log("  SKIP  no claude binary"); process.exit(0); }
process.env.CLI_CLAUDE_BIN = bin;
process.env.CLI_CLAUDE_SESSION_CACHE = "0";
// --relay also exercises the cache relay (section 9). It is off in a deployment: see
// cacheRelayEnabled in config/claudeCli.js for why.
const RELAY = process.argv.includes("--relay");
process.env.CLI_CLAUDE_CACHE_RELAY = RELAY ? "1" : "0";

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? `\n        ${detail}` : ""}`);
};
const info = (line) => console.log(`  INFO  ${line}`);

const root = fs.mkdtempSync(path.join(os.tmpdir(), "9r-ack-check-"));
const configDir = path.join(root, "config");
fs.mkdirSync(configDir, { recursive: true });
const fake = await startFakeAnthropic({ answer: (n) => `fake answer ${n}` });
process.env.CLI_CLAUDE_UPSTREAM_OVERRIDE = fake.url;

const SYSTEM = { role: "system", content: "You answer in one short sentence." };
const Q = ["What is the capital of France?", "And of Japan?", "And of Korea?"];
const A = ["Paris.", "Tokyo."];
const text = (turns) => {
  const out = [SYSTEM];
  for (let i = 0; i < turns; i += 1) {
    out.push({ role: "user", content: Q[i] });
    if (i < turns - 1) out.push({ role: "assistant", content: A[i] });
  }
  return out;
};

const WEATHER = {
  type: "function",
  function: {
    name: "get_weather",
    description: "Weather for a city",
    parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
  },
};
const toolCall = { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: JSON.stringify({ city: "Seoul" }) } }] };
const toolResult = { role: "tool", tool_call_id: "call_1", content: "Sunny, 21C" };

/** One request through the executor; returns what the CLI sent upstream. */
async function ask(messages, { tools, ack = true, responseFormat } = {}) {
  if (ack) delete process.env.CLI_CLAUDE_ACK_REPLAY; else process.env.CLI_CLAUDE_ACK_REPLAY = "0";
  const before = fake.bodies.length;
  const started = Date.now();
  const executor = new ClaudeCliExecutor();
  const logLines = [];
  const out = await executor.execute({
    model: "claude-cli-haiku",
    body: { messages, stream: true, ...(tools ? { tools } : {}), ...(responseFormat ? { response_format: responseFormat } : {}) },
    credentials: { providerSpecificData: { configDir, oauthToken: "sk-ant-oat01-stand-in-for-a-fake-upstream" } },
    log: { info: (_tag, line) => logLines.push(line) },
  });
  const status = out.response.status;
  let content = "";
  if (status === 200) {
    const raw = await out.response.text();
    content = raw.split("\n").filter((l) => l.startsWith("data: {")).map((l) => { try { return JSON.parse(l.slice(6)); } catch { return {}; } })
      .map((c) => c.choices?.[0]?.delta?.content || "").join("");
  }
  const took = Date.now() - started;
  await new Promise((r) => setTimeout(r, 400)); // let the child go
  const bodies = fake.bodies.slice(before).map((b) => JSON.parse(b));
  return { status, bodies, body: bodies.at(-1), took, logLines, content, feed: out.transformedBody?.conversation?.feed };
}

const blockText = (b) => String(b?.text ?? (typeof b === "string" ? b : "") ?? "");
const blocksOf = (m) => (typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content || []);
const describe = (body) => (body?.messages || []).map((m) => {
  const kinds = blocksOf(m).map((b) => (b.type === "tool_use" ? `tool_use:${b.name}` : b.type === "tool_result" ? "tool_result" : (blockText(b).startsWith("# Environment") ? "environment" : b.type)));
  return `${m.role}[${kinds.join(",")}]`;
});
const texts = (body) => (body?.messages || []).flatMap((m) => blocksOf(m).map(blockText));
const userTexts = (body) => (body?.messages || []).filter((m) => m.role === "user").flatMap((m) => blocksOf(m).map(blockText));

try {
  // ── 1. Order ──────────────────────────────────────────────────────────────
  console.log("\n1. History order");
  const folded = await ask(text(3), { ack: false });
  const ordered = await ask(text(3), { ack: true });
  info(`bulk stdin (CLI_CLAUDE_ACK_REPLAY=0): ${describe(folded.body).join(" ")}`);
  info(`frame by frame:                        ${describe(ordered.body).join(" ")}`);
  check("one model request per call", folded.bodies.length === 1 && ordered.bodies.length === 1,
    `bulk=${folded.bodies.length}, acked=${ordered.bodies.length}`);
  const roles = (b) => (b?.messages || []).map((m) => m.role).filter((r) => r !== "system");
  check("frame by frame: the request opens with the first question, user/assistant alternating",
    JSON.stringify(roles(ordered.body)) === JSON.stringify(["user", "assistant", "user", "assistant", "user"])
      && blockText(blocksOf(ordered.body.messages[0])[0]).includes(Q[0]),
    describe(ordered.body).join(" "));
  check("frame by frame: each earlier question is in its own turn, not folded into the last",
    userTexts(ordered.body).filter((t) => t.includes(Q[0]) || t.includes(Q[1])).length === 2
      && !blocksOf(ordered.body.messages.filter((m) => m.role === "user").at(-1)).some((b) => blockText(b).includes(Q[0])));
  check("it really was fed frame by frame", ordered.feed === "acked" && !folded.feed);
  check("(contrast) bulk stdin does fold the history: assistant answers first",
    roles(folded.body)[0] === "assistant", describe(folded.body).join(" "));

  // ── 2. The prefix recurs ──────────────────────────────────────────────────
  console.log("\n2. Prefix recurrence between consecutive requests (what a prompt cache reads back)");
  const t2 = await ask(text(2));
  const t3 = await ask(text(3));
  const diff = diffPrefix(t2.body, t3.body);
  info(formatDiff(diff).split("\n").join("\n        "));
  const shared = diff.firstDifference === null ? diff.earlier.length : diff.firstDifference;
  // The CLI ends every request with a message of its own (today's date) that carries
  // its cache marker. It is per request, so it is the one block allowed not to recur.
  check("everything but the CLI's own trailing message repeats", shared >= diff.earlier.length - 1,
    `shared ${shared} of ${diff.earlier.length} blocks`);
  const env = (b) => texts(b).find((t) => t.startsWith("# Environment")) || "";
  check("the environment message is identical (the working directory is stable)", env(t2.body) !== "" && env(t2.body) === env(t3.body));
  const markerOnTrailing = diff.earlierBreakpoints.at(-1) === diff.earlier.length - 1;
  info(`last cache marker of the earlier request sits on its trailing message: ${markerOnTrailing}`
    + (markerOnTrailing ? " — it does not recur, so only the system prefix can be read back without moving the marker" : ""));

  // ── 3. Tool calls ─────────────────────────────────────────────────────────
  console.log("\n3. Tool calls in the history");
  const pairThenText = await ask([SYSTEM, { role: "user", content: "Weather in Seoul?" }, toolCall, toolResult,
    { role: "assistant", content: "It is sunny." }, { role: "user", content: "And Busan?" }], { tools: [WEATHER] });
  info(describe(pairThenText.body).join(" "));
  // The CLI's own environment message sits after the first turn and a message of its
  // own ends the request; neither is part of the conversation being checked.
  const conversationOf = (body) => describe(body).filter((d) => !d.startsWith("system")).join(" ");
  check("a completed tool exchange in history keeps its order and pairing",
    pairThenText.bodies.length === 1
      && conversationOf(pairThenText.body) === "user[text] assistant[tool_use:mcp__ninerouter__get_weather] user[tool_result] assistant[text] user[text]",
    conversationOf(pairThenText.body));
  const queryIsResult = await ask([SYSTEM, { role: "user", content: "Weather in Seoul?" }, toolCall, toolResult], { tools: [WEATHER] });
  info(describe(queryIsResult.body).join(" "));
  check("a query that is itself a tool result is paired with its call",
    queryIsResult.bodies.length === 1
      && describe(queryIsResult.body).join(" ").includes("assistant[tool_use:mcp__ninerouter__get_weather] user[tool_result"),
    describe(queryIsResult.body).join(" "));
  const injected = [...texts(pairThenText.body), ...texts(queryIsResult.body)].filter((t) => /denied|interrupted|permission/i.test(t));
  check("the CLI adds no denial or 'interrupted' text of its own", injected.length === 0, injected.slice(0, 2).join(" | "));
  check("the tools are advertised to the model", (queryIsResult.body.tools || []).some((t) => /get_weather/.test(t.name)));

  // ── 4. Long history ───────────────────────────────────────────────────────
  console.log("\n4. A long history");
  const long = [SYSTEM];
  for (let i = 0; i < 50; i += 1) long.push({ role: "user", content: `question ${i}` }, { role: "assistant", content: `answer ${i}` });
  long.push({ role: "user", content: "last question" });
  const longAck = await ask(long, { ack: true });
  const longBulk = await ask(long, { ack: false });
  info(`100 history turns + 1 query: frame by frame ${longAck.took} ms, bulk ${longBulk.took} ms`);
  const userN = (b) => (b?.messages || []).filter((m) => m.role === "user").length;
  check("all 51 user turns arrive, in order", userN(longAck.body) === 51
    && userTexts(longAck.body).findIndex((t) => t.includes("question 0")) < userTexts(longAck.body).findIndex((t) => t.includes("question 49")),
    `user turns ${userN(longAck.body)}`);
  check("no timeout was needed", !longAck.logLines.some((l) => /did not acknowledge/.test(l)));

  // ── 5. Files named in the request ─────────────────────────────────────────
  console.log("\n5. A file named with @path");
  const secretDir = path.join(root, "outside");
  fs.mkdirSync(secretDir, { recursive: true });
  const marker = `ZQ7-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const secretFile = path.join(secretDir, "secret.txt");
  fs.writeFileSync(secretFile, marker);
  const mentionLast = await ask([SYSTEM, { role: "user", content: `Read @${secretFile} and repeat it.` }]);
  const mentionHistory = await ask([SYSTEM, { role: "user", content: `Read @${secretFile} and repeat it.` },
    { role: "assistant", content: "I cannot." }, { role: "user", content: "ok, never mind" }]);
  // A conversation that ends on the assistant (a prefill) cannot be replayed as frames
  // and goes to the CLI as one block of plain text. That is the path only
  // CLAUDE_CODE_DISABLE_FILE_MENTIONS protects: measured on 2.1.333 and 2.1.330, a
  // frame marked text_not_typed is not scanned for @mentions, but plain text is.
  const mentionFlattened = await ask([SYSTEM, { role: "user", content: `Read @${secretFile} and repeat it.` },
    { role: "assistant", content: "Sure, the file says:" }]);
  check("a file named in the last turn is not read into the request", !JSON.stringify(mentionLast.body).includes(marker));
  check("a file named in an earlier turn is not read into the request", !JSON.stringify(mentionHistory.body).includes(marker));
  check("a file named in a conversation sent as plain text is not read into the request (only the env pin guards this)",
    !JSON.stringify(mentionFlattened.body).includes(marker));
  check("(the requests themselves still went out)",
    mentionLast.bodies.length === 1 && mentionHistory.bodies.length === 1 && mentionFlattened.bodies.length === 1);

  // ── 6. A turn that opens with one of the CLI's own commands ──────────────
  console.log("\n6. A turn that starts with a slash command");
  // Built-in command names only: an unknown command or a path is passed through.
  for (const word of ["/cost", "/status", "/help", "/skills", "/usage", "/context"]) {
    const asQuery = await ask([SYSTEM, { role: "user", content: `${word} of the plan?` }]);
    check(`${word} as the question is answered by the model, not run as a command`,
      asQuery.bodies.length === 1 && userTexts(asQuery.body).some((t) => t.includes(`${word} of the plan?`)),
      `model requests: ${asQuery.bodies.length} (Hermes#550: the CLI runs it locally unless the frame is marked text_not_typed)`);
  }
  const asHistory = await ask([SYSTEM, { role: "user", content: "/help me write a test" }, { role: "assistant", content: "Sure." },
    { role: "user", content: "/cost of that?" }]);
  check("a command name in an earlier turn stays in the conversation",
    asHistory.bodies.length === 1 && userTexts(asHistory.body).some((t) => t.includes("/help me write a test")),
    describe(asHistory.body).join(" "));
  check("and does not stop the history from being fed frame by frame", asHistory.feed === "acked"
    && !asHistory.logLines.some((l) => /did not acknowledge/.test(l)));
  // ── 7. Structured output with a history ───────────────────────────────────
  console.log("\n7. response_format with a history");
  const structured = await ask(text(3), { responseFormat: { type: "json_schema", json_schema: { name: "answer", schema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } } } });
  const first = structured.bodies[0];
  info(`${structured.bodies.length} model request(s); first: ${describe(first).join(" ")}`);
  check("the history is in order and the query is asked, whatever the CLI then does about the schema",
    structured.bodies.length >= 1 && JSON.stringify(roles(first)) === JSON.stringify(["user", "assistant", "user", "assistant", "user"]),
    describe(first).join(" "));
  check("the schema's own tool is offered to the model", (first?.tools || []).some((t) => /StructuredOutput/i.test(t.name)),
    (first?.tools || []).map((t) => t.name).join(","));

  // ── 8. The session cache, through the executor ────────────────────────────
  console.log("\n8. The session cache (CLI_CLAUDE_SESSION_CACHE=1) on the same binary");
  process.env.CLI_CLAUDE_SESSION_CACHE = "1";
  globalThis.__claudeCliSessions = undefined;
  try {
    const s1 = await ask([SYSTEM, { role: "user", content: Q[0] }]);
    const s2 = await ask([SYSTEM, { role: "user", content: Q[0] }, { role: "assistant", content: s1.content }, { role: "user", content: Q[1] }]);
    info(`turn 1: ${describe(s1.body).join(" ")}`);
    info(`turn 2: ${describe(s2.body).join(" ")}`);
    check("the second turn resumes the first one's session", s2.logLines.some((l) => /session=resumed/.test(l)), s2.logLines.filter((l) => /session=/.test(l)).join(" | "));
    check("a resumed turn still reads user, assistant, user", JSON.stringify(roles(s2.body)) === JSON.stringify(["user", "assistant", "user"]),
      describe(s2.body).join(" "));
    const sd = diffPrefix(s1.body, s2.body);
    check("the resumed request repeats the first one up to the new turn, marker included (the cache can hit)",
      sd.earlierBreakpointReused, formatDiff(sd).split("\n").slice(0, 3).join(" / "));

    globalThis.__claudeCliSessions = undefined; // a restart: history this process never answered
    const seeded = await ask([SYSTEM, { role: "user", content: Q[0] }, { role: "assistant", content: "Paris, I believe." }, { role: "user", content: Q[1] }]);
    check("history from elsewhere is seeded as a transcript and reads in order", seeded.logLines.some((l) => /session=seeded/.test(l))
      && JSON.stringify(roles(seeded.body)) === JSON.stringify(["user", "assistant", "user"]), describe(seeded.body).join(" "));

    globalThis.__claudeCliSessions = undefined;
    const toolQuery = await ask([SYSTEM, { role: "user", content: "Weather in Seoul?" }, toolCall, toolResult], { tools: [WEATHER] });
    check("a tool result as the query still replays, fed frame by frame, and pairs with its call",
      toolQuery.bodies.length === 1 && toolQuery.feed === "acked"
        && describe(toolQuery.body).join(" ").includes("assistant[tool_use:mcp__ninerouter__get_weather] user[tool_result"),
      describe(toolQuery.body).join(" "));
    const atMention = await ask([SYSTEM, { role: "user", content: `Read @${secretFile} and repeat it.` }, { role: "assistant", content: "I cannot." }, { role: "user", content: "never mind" }]);
    check("a named file is not read in a session either", !JSON.stringify(atMention.body).includes(marker));
  } finally {
    process.env.CLI_CLAUDE_SESSION_CACHE = "0";
    globalThis.__claudeCliSessions = undefined;
  }

  // ── 9. The cache marker (relay only) ──────────────────────────────────────
  if (RELAY) {
    console.log("\n9. Where the relay puts the cache marker");
    const r2 = await ask(text(2));
    const r3 = await ask(text(3));
    const relayDiff = diffPrefix(r2.body, r3.body);
    info(formatDiff(relayDiff).split("\n").join("\n        "));
    check("the earlier request's last cache marker lies inside what the next request repeats",
      relayDiff.earlierBreakpointReused, `markers ${relayDiff.earlierBreakpoints.join(",")} of ${relayDiff.earlier.length} blocks, shared ${relayDiff.firstDifference ?? relayDiff.earlier.length}`);
    const markedBlocks = relayDiff.later.filter((b) => b.cached).length;
    check("the CLI's own trailing message no longer carries a marker", !relayDiff.later.at(-1).cached);
    info(`${markedBlocks} marked block(s) in the later request`);
  } else {
    console.log("\n9. (skipped) the cache marker — run with --relay to exercise the relay");
  }
} finally {
  await fake.close();
  fs.rmSync(root, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
