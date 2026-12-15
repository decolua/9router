// Upstream injects the Command Code CLI's own prompt whenever params.system is
// blank, so the proxy must never send a blank one.
import { describe, it, expect } from "vitest";
import { CommandCodeExecutor, NEUTRAL_SYSTEM_PROMPT } from "../../open-sse/executors/commandcode.js";
import { openaiToCommandCodeRequest } from "../../open-sse/translator/request/openai-to-commandcode.js";

const wireSystem = (messages) => {
  const body = openaiToCommandCodeRequest("m", { messages }, true, {});
  return new CommandCodeExecutor().transformRequest("m", body, true, {}).params.system;
};
const user = { role: "user", content: "hi" };

describe("CommandCode never triggers the upstream CLI prompt", () => {
  it("fills in a neutral system when the client sends none or a blank one", () => {
    expect(wireSystem([user])).toBe(NEUTRAL_SYSTEM_PROMPT);
    expect(wireSystem([{ role: "system", content: " \n" }, user])).toBe(NEUTRAL_SYSTEM_PROMPT);
    expect(NEUTRAL_SYSTEM_PROMPT.trim()).not.toBe("");
  });

  it.each([[[]], [[{ type: "text", text: "" }]], [null]])("treats native system %j as blank", (system) => {
    const out = new CommandCodeExecutor().transformRequest("m", { params: { system, messages: [] } });
    expect(out.params.system).toBe(NEUTRAL_SYSTEM_PROMPT);
  });

  it("keeps the client's system and developer prompts untouched", () => {
    expect(wireSystem([{ role: "system", content: "Be brief." }, user])).toBe("Be brief.");
    expect(wireSystem([{ role: "developer", content: "Be brief." }, user])).toBe("Be brief.");
    const native = [{ type: "text", text: "Mine" }];
    const out = new CommandCodeExecutor().transformRequest("m", { params: { system: native, messages: [] } });
    expect(out.params.system).toBe(native);
  });
});
