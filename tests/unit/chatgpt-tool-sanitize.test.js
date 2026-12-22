// Regression for #6113 — the ChatGPT plan executor rejected the whole request
// with a generic 400 when a client (e.g. Codex CLI) sent tool types the plan
// endpoint does not support. Unsupported tools must be stripped; namespace
// wrappers must be flattened into additional_tools consistently.
import { afterEach, describe, expect, it, vi } from "vitest";

import { ChatGptExecutor, prepareChatGptRequest } from "../../open-sse/executors/chatgpt.js";
import { BaseExecutor } from "../../open-sse/executors/base.js";
import { CHATGPT_PLAN_SCOPE } from "../../open-sse/config/chatgpt.js";

const fnTool = (name) => ({ type: "function", name, parameters: { type: "object", properties: {} } });

afterEach(() => vi.restoreAllMocks());

describe("prepareChatGptRequest tool sanitization", () => {
  it("strips unsupported tool types instead of throwing", () => {
    const body = prepareChatGptRequest("gpt-6.3-astra", {
      input: "hello",
      tools: [
        fnTool("read_file"),
        { type: "web_search" },
        { type: "tool_search", execution: "sync" },
        { type: "image_generation" },
        { type: "code_interpreter" },
        { type: "custom", name: "freeform" },
      ],
    });

    expect(body.tools).toEqual([{ type: "web_search" }]);
    const additional = body.input.find((item) => item.type === "additional_tools");
    expect(additional.tools.map((tool) => `${tool.type}:${tool.name}`)).toEqual([
      "function:read_file",
      "custom:freeform",
    ]);
    expect(body.input.some((item) => item.type === "additional_tools" && item.tools.some((tool) => tool.type === "tool_search"))).toBe(false);
  });

  it("flattens namespace wrappers and moves their client tools into additional_tools", () => {
    const body = prepareChatGptRequest("gpt-6.3-astra", {
      input: "hello",
      tools: [
        {
          type: "namespace",
          name: "workspace",
          tools: [fnTool("list_files"), { type: "custom", name: "note" }],
        },
        { type: "web_search_preview" },
      ],
    });

    expect(body.tools).toEqual([{ type: "web_search_preview" }]);
    const additional = body.input.find((item) => item.type === "additional_tools");
    expect(additional.tools.map((tool) => tool.name)).toEqual(["list_files", "note"]);
    expect(body.tools.some((tool) => tool.type === "namespace")).toBe(false);
  });

  it("filters unsupported tools inside existing additional_tools input items", () => {
    const body = prepareChatGptRequest("gpt-6.3-astra", {
      input: [
        {
          type: "additional_tools",
          role: "developer",
          tools: [
            fnTool("keep_me"),
            { type: "local_shell" },
            { type: "namespace", name: "ns", tools: [fnTool("nested")] },
          ],
        },
        { type: "message", role: "system", content: "be brief" },
        { type: "message", role: "user", content: "hello" },
      ],
    });

    const additional = body.input[0];
    expect(additional.tools.map((tool) => tool.name)).toEqual(["keep_me", "nested"]);
    expect(body.input[1].role).toBe("developer");
  });

  it("keeps structural validation for malformed tools", () => {
    expect(() => prepareChatGptRequest("gpt-6.3-astra", { input: "hi", tools: "nope" }))
      .toThrow("Invalid ChatGPT tools.");
    expect(() => prepareChatGptRequest("gpt-6.3-astra", { input: "hi", tools: [null] }))
      .toThrow("Invalid ChatGPT tools.");
  });
});

describe("ChatGptExecutor.execute", () => {
  const credentials = {
    accessToken: "token",
    providerSpecificData: { scopes: [CHATGPT_PLAN_SCOPE] },
  };

  it("does not return a 400 when the client sends unsupported tool types", async () => {
    const execSpy = vi.spyOn(BaseExecutor.prototype, "execute").mockResolvedValue({ ok: true });
    const result = await new ChatGptExecutor().execute({
      model: "gpt-6.3-astra",
      stream: true,
      credentials,
      body: { input: "hello", tools: [fnTool("read_file"), { type: "tool_search" }] },
    });

    expect(execSpy).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ ok: true });
  });

  it("still returns 400 for structurally invalid tools", async () => {
    const execSpy = vi.spyOn(BaseExecutor.prototype, "execute").mockResolvedValue({ ok: true });
    const result = await new ChatGptExecutor().execute({
      model: "gpt-6.3-astra",
      stream: true,
      credentials,
      body: { input: "hello", tools: "nope" },
    });

    expect(execSpy).not.toHaveBeenCalled();
    expect(result.response.status).toBe(400);
  });
});
