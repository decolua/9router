// Regression for #6124 — non-Lite Codex models never prompt-cache `instructions`.
// A client-supplied system prompt must move into the cacheable input prefix as a
// developer message while `instructions` stays a short constant.
import { describe, it, expect } from "vitest";

import { CodexExecutor } from "../../open-sse/executors/codex.js";
import {
  CODEX_DEFAULT_INSTRUCTIONS,
  CODEX_CACHED_INSTRUCTIONS_NOTE,
} from "../../open-sse/config/codexInstructions.js";

const credentials = { connectionId: "fixture", accessToken: "fixture-token" };
const userMessage = { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] };

describe("Codex non-Lite system prompt caching", () => {
  it("moves a client-supplied instructions string into a leading developer message", () => {
    const executor = new CodexExecutor();
    const body = executor.transformRequest("gpt-6.2-astra", {
      model: "gpt-6.2-astra",
      instructions: "You are a concise pirate.",
      input: [structuredClone(userMessage)],
    }, true, credentials);

    expect(body.instructions).toBe(CODEX_CACHED_INSTRUCTIONS_NOTE);
    expect(body.instructions).not.toBe("You are a concise pirate.");
    expect(body.input[0]).toEqual({
      type: "message",
      role: "developer",
      content: [{ type: "input_text", text: "You are a concise pirate." }],
    });
    expect(body.input[1]).toMatchObject({ role: "user" });
    expect(body.input).toHaveLength(2);
  });

  it("still injects the default instructions when the client supplied none", () => {
    const executor = new CodexExecutor();
    const body = executor.transformRequest("gpt-6.2-astra", {
      model: "gpt-6.2-astra",
      instructions: "",
      input: [structuredClone(userMessage)],
    }, true, credentials);

    expect(body.instructions).toBe(CODEX_DEFAULT_INSTRUCTIONS);
    expect(body.input).toHaveLength(1);
    expect(body.input[0]).toMatchObject({ role: "user" });
  });

  it("leaves the default instructions in place without duplicating them into input", () => {
    const executor = new CodexExecutor();
    const body = executor.transformRequest("gpt-6.2-astra", {
      model: "gpt-6.2-astra",
      instructions: CODEX_DEFAULT_INSTRUCTIONS,
      input: [structuredClone(userMessage)],
    }, true, credentials);

    expect(body.instructions).toBe(CODEX_DEFAULT_INSTRUCTIONS);
    expect(body.input).toHaveLength(1);
  });

  it("does not move instructions on the compact endpoint", () => {
    const executor = new CodexExecutor();
    const body = executor.transformRequest("gpt-6.2-astra", {
      model: "gpt-6.2-astra",
      _compact: true,
      instructions: "Compact prompt",
      input: [structuredClone(userMessage)],
    }, true, credentials);

    expect(body.instructions).toBe("Compact prompt");
    expect(body.input).toHaveLength(1);
  });

  it("keeps the existing Lite prefix path for responsesLite models", () => {
    const executor = new CodexExecutor();
    const body = executor.transformRequest("gpt-6-luna", {
      model: "gpt-6-luna",
      instructions: "Do the task",
      input: [structuredClone(userMessage)],
    }, true, credentials);

    expect(body.instructions).toBe("");
    expect(body.input[0].type).toBe("additional_tools");
    expect(body.input[1]).toMatchObject({
      type: "message",
      role: "developer",
      content: [{ type: "input_text", text: "Do the task" }],
    });
    expect(body.input.filter((item) => item?.type === "message" && item?.role === "developer")).toHaveLength(1);
  });
});
