import { describe, expect, it } from "vitest";

import { translateRequest } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { CLAUDE_SYSTEM_PROMPT } from "../../open-sse/config/appConstants.js";
import "../translator/registerAll.js";

// The anthropic provider (API key) calls the Messages API as a plain client.
// Only the claude provider (subscription OAuth) presents itself as Claude Code.
const texts = (system) => (Array.isArray(system) ? system.map((b) => b.text) : []);
const openaiBody = (messages) => ({ model: "claude-sonnet-5-5", messages });

describe("anthropic provider sends plain Messages API requests", () => {
  it("does not add the Claude Code identity for OpenAI clients", () => {
    const out = translateRequest(FORMATS.OPENAI, FORMATS.CLAUDE, "claude-sonnet-5-5",
      openaiBody([{ role: "user", content: "hi" }]), true, null, "anthropic");
    expect(out.system).toBeUndefined();
  });

  it("keeps the client's own system prompt", () => {
    const out = translateRequest(FORMATS.OPENAI, FORMATS.CLAUDE, "claude-sonnet-5-5",
      openaiBody([{ role: "system", content: "Be brief." }, { role: "user", content: "hi" }]), true, null, "anthropic");
    expect(texts(out.system)).toEqual(["Be brief."]);
    expect(out.system[0].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  });

  it("still adds the Claude Code identity on the claude subscription provider", () => {
    const out = translateRequest(FORMATS.OPENAI, FORMATS.CLAUDE, "claude-sonnet-5-5",
      openaiBody([{ role: "user", content: "hi" }]), true, null, "claude");
    expect(texts(out.system)).toContain(CLAUDE_SYSTEM_PROMPT);
  });
});
