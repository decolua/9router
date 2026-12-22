import { describe, it, expect } from "vitest";
import { buildReplayFrames, conversationSessionId } from "../../open-sse/executors/claudeCliReplay.js";
import { buildClaudeCliArgs, planClaudeCliInvocation } from "../../open-sse/executors/claude-cli.js";
import { CLAUDE_CLI_MCP_TOOL_PREFIX } from "../../open-sse/config/claudeCli.js";

/**
 * One session id for every request of a conversation (Hermes does the same).
 *
 * With the account's feature flags on, the CLI names a per-session scratchpad
 * directory in the environment message near the top of every request, so a new
 * session id per spawn moves the cache prefix each time. `--no-session-persistence`
 * keeps nothing on disk either way; the id only has to stay the same. Measured on
 * 2.1.333 (Windows) and 2.1.330 (Linux, the image's version): the two flags
 * together are accepted, for consecutive and for concurrent children sharing an id.
 */

const build = (messages) => buildReplayFrames(messages, CLAUDE_CLI_MCP_TOOL_PREFIX);
const SYSTEM = "be brief";
const TWO = [{ role: "user", content: "q1" }, { role: "assistant", content: "a1" }, { role: "user", content: "q2" }];
const THREE = [...TWO, { role: "assistant", content: "a2" }, { role: "user", content: "q3" }];
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("conversationSessionId", () => {
  it("is a valid v4 UUID", () => {
    expect(conversationSessionId(SYSTEM, build(TWO).frames)).toMatch(UUID_V4);
  });

  it("does not change as the conversation grows", () => {
    expect(conversationSessionId(SYSTEM, build(THREE).frames)).toBe(conversationSessionId(SYSTEM, build(TWO).frames));
  });

  it("is told apart by the system prompt and by how the conversation starts", () => {
    const base = conversationSessionId(SYSTEM, build(TWO).frames);
    expect(conversationSessionId("be verbose", build(TWO).frames)).not.toBe(base);
    expect(conversationSessionId(SYSTEM, build([{ role: "user", content: "other" }, ...TWO.slice(1)]).frames)).not.toBe(base);
  });

  it("does not depend on the order of keys inside a block", () => {
    const a = [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] }, ...TWO.slice(1)];
    const first = conversationSessionId(SYSTEM, build(a).frames);
    const reordered = [{ role: "user", content: [{ image_url: { url: "data:image/png;base64,AAAA" }, type: "image_url" }] }, ...TWO.slice(1)];
    expect(conversationSessionId(SYSTEM, build(reordered).frames)).toBe(first);
  });

  it("has nothing to say for a conversation that is not replayed", () => {
    expect(conversationSessionId(SYSTEM, null)).toBeNull();
    expect(conversationSessionId(SYSTEM, [])).toBeNull();
  });
});

describe("the arguments of a stateless request", () => {
  const count = (args, flag) => args.filter((a) => a === flag).length;

  it("carry the conversation's id and still keep nothing on disk", () => {
    const args = buildClaudeCliArgs({ model: "claude-cli-haiku", maxTurns: 1, streamJsonInput: true, stableSessionId: "11111111-2222-4333-8444-555555555555" });
    expect(count(args, "--no-session-persistence")).toBe(1);
    expect(count(args, "--session-id")).toBe(1);
    expect(args[args.indexOf("--session-id") + 1]).toBe("11111111-2222-4333-8444-555555555555");
  });

  it("are as before without one", () => {
    const args = buildClaudeCliArgs({ model: "claude-cli-haiku", maxTurns: 1, streamJsonInput: true });
    expect(count(args, "--no-session-persistence")).toBe(1);
    expect(count(args, "--session-id")).toBe(0);
  });

  it("leave the session cache's own ids alone, with no second --session-id", () => {
    const created = buildClaudeCliArgs({ model: "m", maxTurns: 1, streamJsonInput: true, sessionId: "aaaaaaaa-0000-4000-8000-000000000001", stableSessionId: "11111111-2222-4333-8444-555555555555" });
    expect(count(created, "--session-id")).toBe(1);
    expect(created[created.indexOf("--session-id") + 1]).toBe("aaaaaaaa-0000-4000-8000-000000000001");
    expect(count(created, "--no-session-persistence")).toBe(0);
    const resumed = buildClaudeCliArgs({ model: "m", maxTurns: 1, streamJsonInput: true, resumeId: "aaaaaaaa-0000-4000-8000-000000000001", stableSessionId: "11111111-2222-4333-8444-555555555555" });
    expect(count(resumed, "--session-id")).toBe(0);
    expect(count(resumed, "--resume")).toBe(1);
  });
});

describe("planClaudeCliInvocation", () => {
  const plan = (messages) => planClaudeCliInvocation({ model: "claude-cli-haiku", messages: [{ role: "system", content: SYSTEM }, ...messages] });
  const idOf = (p) => p.args[p.args.indexOf("--session-id") + 1];

  it("gives every turn of one conversation the same id", () => {
    const a = plan(TWO);
    const b = plan(THREE);
    expect(a.args).toContain("--session-id");
    expect(idOf(a)).toMatch(UUID_V4);
    expect(idOf(b)).toBe(idOf(a));
  });

  it("gives another conversation another id", () => {
    expect(idOf(plan([{ role: "user", content: "different start" }, ...TWO.slice(1)]))).not.toBe(idOf(plan(TWO)));
  });

  it("gives a conversation sent as plain text none: there is nothing to share", () => {
    const flattened = plan([{ role: "user", content: "q" }, { role: "assistant", content: "prefill" }]);
    expect(flattened.replayed).toBe(false);
    expect(flattened.args).not.toContain("--session-id");
    expect(flattened.args).toContain("--no-session-persistence");
  });
});
