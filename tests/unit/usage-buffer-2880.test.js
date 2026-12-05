import { describe, it, expect, afterEach } from "vitest";
import { addBufferToUsage, resolveUsageBufferTokens } from "../../open-sse/utils/usageTracking.js";

describe("#2880 usage buffer default & opt-in USAGE_BUFFER_TOKENS", () => {
  const prevEnv = process.env.USAGE_BUFFER_TOKENS;

  afterEach(() => {
    if (prevEnv === undefined) {
      delete process.env.USAGE_BUFFER_TOKENS;
    } else {
      process.env.USAGE_BUFFER_TOKENS = prevEnv;
    }
  });

  it("defaults to 0 buffer so client prompt_tokens and cache ratios match upstream usage exactly", () => {
    delete process.env.USAGE_BUFFER_TOKENS;
    expect(resolveUsageBufferTokens()).toBe(0);

    const openaiUsage = addBufferToUsage({
      prompt_tokens: 15478,
      completion_tokens: 546,
      total_tokens: 16024,
      prompt_tokens_details: { cached_tokens: 12018 },
    });
    expect(openaiUsage).toEqual({
      prompt_tokens: 15478,
      completion_tokens: 546,
      total_tokens: 16024,
      prompt_tokens_details: { cached_tokens: 12018 },
    });

    const claudeUsage = addBufferToUsage({
      input_tokens: 423,
      output_tokens: 12,
      cache_read_input_tokens: 300,
    });
    expect(claudeUsage).toEqual({
      input_tokens: 423,
      output_tokens: 12,
      cache_read_input_tokens: 300,
    });
  });

  it("backfills total_tokens when omitted in OpenAI usage without altering prompt_tokens", () => {
    delete process.env.USAGE_BUFFER_TOKENS;
    const out = addBufferToUsage({ prompt_tokens: 14, completion_tokens: 9 });
    expect(out).toEqual({ prompt_tokens: 14, completion_tokens: 9, total_tokens: 23 });
  });

  it("applies legacy headroom padding only when USAGE_BUFFER_TOKENS is set to a positive number", () => {
    process.env.USAGE_BUFFER_TOKENS = "2000";
    expect(resolveUsageBufferTokens()).toBe(2000);
    expect(
      addBufferToUsage({ prompt_tokens: 14, completion_tokens: 9, total_tokens: 23 })
    ).toEqual({
      prompt_tokens: 2014,
      completion_tokens: 9,
      total_tokens: 2023,
    });

    process.env.USAGE_BUFFER_TOKENS = "-100";
    expect(resolveUsageBufferTokens()).toBe(0);
    process.env.USAGE_BUFFER_TOKENS = "not-a-number";
    expect(resolveUsageBufferTokens()).toBe(0);
  });
});
