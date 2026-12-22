import { describe, it, expect } from "vitest";
import { DefaultExecutor } from "../../open-sse/executors/default.js";
import { MODEL_PRICING } from "../../open-sse/providers/pricing.js";

describe("NVIDIA NIM quirks and DeepSeek V4 Pro pricing", () => {
  it("injects force_nonempty_content only for allowlisted NIM models without mutating body", () => {
    const executor = new DefaultExecutor("nvidia");
    const originalBody = {
      model: "nvidia/nemotron-3.5-lightning-30b-a3b",
      messages: [{ role: "user", content: "fix lint" }],
      client_metadata: { client: "claude-code" },
      chat_template_kwargs: { enable_thinking: true },
    };

    const transformed = executor.transformRequest(
      "nvidia/nemotron-3.5-lightning-30b-a3b",
      originalBody,
      true,
      null
    );

    expect(transformed.chat_template_kwargs).toEqual({
      enable_thinking: true,
      force_nonempty_content: true,
    });
    expect(transformed.client_metadata).toBeUndefined();
    expect(originalBody.chat_template_kwargs).toEqual({ enable_thinking: true });
    expect(originalBody.client_metadata).toEqual({ client: "claude-code" });

    const otherBody = {
      model: "meta/llama-3.3-70b-instruct",
      messages: [{ role: "user", content: "hello" }],
    };
    const otherTransformed = executor.transformRequest(
      "meta/llama-3.3-70b-instruct",
      otherBody,
      true,
      null
    );
    expect(otherTransformed.chat_template_kwargs).toBeUndefined();
  });

  it("uses exact 5-key pricing schema for deepseek-v4-pro", () => {
    expect(MODEL_PRICING["deepseek-v4-pro"]).toEqual({
      input: 0.66,
      output: 1.98,
      cached: 0.022,
      reasoning: 1.98,
      cache_creation: 0.66,
    });
  });
});
