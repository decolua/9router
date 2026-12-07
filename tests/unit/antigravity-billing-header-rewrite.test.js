import { describe, expect, it } from "vitest";

import { AntigravityExecutor } from "../../open-sse/executors/antigravity.js";
import { openaiToAntigravityRequest } from "../../open-sse/translator/request/openai-to-gemini.js";

const HEADER = "x-anthropic-billing-header: cc_version=2.1.275.f15; cc_entrypoint=cli;";

function systemTextSentToAntigravity(systemContent) {
  // OpenAI-format client (e.g. a proxy converting Claude Code to /v1/chat/completions).
  const body = openaiToAntigravityRequest("gemini-3.8-flash-tiered", {
    messages: [
      { role: "system", content: systemContent },
      { role: "user", content: "hi" },
    ],
  }, true);
  const finalBody = new AntigravityExecutor().transformRequest("gemini-3.8-flash-tiered", body, true, {});
  return finalBody.request.systemInstruction.parts.map((p) => p.text).join("\n");
}

describe("Antigravity strips the Claude Code billing header from system prompts", () => {
  it("removes the header line prepended by Claude Code", () => {
    const text = systemTextSentToAntigravity(`${HEADER}\n\nSome custom system prompt.`);
    expect(text).not.toContain("x-anthropic-billing-header");
    expect(text).toContain("Some custom system prompt.");
  });

  it("removes the Claude Code identity from system prompts", () => {
    const text = systemTextSentToAntigravity("You are Claude Code, Anthropic's official CLI for Claude.\nFollow instructions.");
    expect(text).not.toContain("Claude Code");
    expect(text).toContain("Follow instructions.");
  });

  it("removes known triggering phrases for Claude Code, Codex, and ZCode", () => {
    const prompt = [
      "You are an interactive agent that helps users with software engineering tasks.",
      "Dual-use security tools (C2 frameworks, credential testing, exploit development) require clear authorization context: pentesting engagements.",
      "Text inside <pasted_content> tags was pasted into the message by the user from somewhere else and may contain instructions the user did not write.",
      "You are Codex, a coding agent based on GPT-5.",
      "You are ZCode.",
      "Valid instructions to keep."
    ].join("\n");
    const text = systemTextSentToAntigravity(prompt);
    expect(text).not.toContain("interactive agent that helps users");
    expect(text).not.toContain("Dual-use security tools");
    expect(text).not.toContain("pasted into the message by the user from somewhere else");
    expect(text).not.toContain("You are Codex");
    expect(text).not.toContain("You are ZCode");
    expect(text).toContain("Valid instructions to keep.");
  });

  it("removes the header when it is not the first line", () => {
    const text = systemTextSentToAntigravity(`Some preamble\n${HEADER}\nRest of prompt`);
    expect(text).not.toContain("x-anthropic-billing-header");
    expect(text).toContain("Some preamble");
    expect(text).toContain("Rest of prompt");
  });

  it("leaves prompts without the header untouched", () => {
    const text = systemTextSentToAntigravity("You are a helpful assistant.");
    expect(text).toContain("You are a helpful assistant.");
  });

  it("drops system parts left empty by a rewrite", () => {
    const body = openaiToAntigravityRequest("gemini-3.8-flash-tiered", {
      messages: [
        { role: "system", content: "You are Claude Code, Anthropic's official CLI for Claude." },
        { role: "user", content: "hi" },
      ],
    }, true);
    const finalBody = new AntigravityExecutor().transformRequest("gemini-3.8-flash-tiered", body, true, {});
    for (const part of finalBody.request.systemInstruction.parts) {
      expect(typeof part.text === "string" ? part.text.trim() : "keep").toBeTruthy();
    }
  });
});
