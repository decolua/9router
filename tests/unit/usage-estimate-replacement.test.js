import { describe, expect, it } from "vitest";
import { mergeUsage } from "../../open-sse/utils/usageTracking.js";

describe("usage estimate replacement", () => {
  it("replaces an earlier estimated prompt with late provider usage", () => {
    const estimated = {
      prompt_tokens: 217036,
      completion_tokens: 180,
      total_tokens: 217216,
      estimated: true
    };
    const actual = {
      prompt_tokens: 87107,
      completion_tokens: 211,
      total_tokens: 87318,
      input_tokens_details: { cached_tokens: 86528 }
    };

    expect(mergeUsage(estimated, actual)).toEqual(actual);
  });

  it("still max-merges multiple real usage events", () => {
    const start = { prompt_tokens: 100, completion_tokens: 1, cache_read_input_tokens: 200 };
    const delta = { completion_tokens: 50 };

    expect(mergeUsage(start, delta)).toMatchObject({
      prompt_tokens: 100,
      completion_tokens: 50,
      cache_read_input_tokens: 200
    });
  });
});
