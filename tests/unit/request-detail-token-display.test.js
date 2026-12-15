// RequestDetailsTab and usage chart token display helpers (issues #3890, #5670).
// The components are "use client" JSX, so the pure helpers live in
// tokenDisplay.js and are imported here directly.
import { describe, it, expect } from "vitest";
import {
  getCachedTokens,
  getCacheCreationTokens,
  getOutputTokens,
  getInputTokens,
  fmtCompactTokens,
} from "@/app/(dashboard)/dashboard/usage/components/tokenDisplay.js";

describe("request detail cache breakdown", () => {
  it.each(["prompt_tokens_details", "input_tokens_details"])("reads old %s without changing input", (field) => {
    const tokens = { prompt_tokens: 1000, [field]: { cached_tokens: 768, cache_creation_tokens: 12 } };
    expect(getInputTokens(tokens)).toBe(1000);
    expect(getCachedTokens(tokens)).toBe(768);
    expect(getCacheCreationTokens(tokens)).toBe(12);
  });

  it("handles absent tokens and honors an explicit canonical zero", () => {
    expect(getCachedTokens(null)).toBe(0);
    expect(getCacheCreationTokens(undefined)).toBe(0);
    expect(getCachedTokens({ cached_tokens: 0, cache_read_input_tokens: 30 })).toBe(0);
    expect(getCachedTokens({ cache_read_input_tokens: 70 })).toBe(70);
  });
});

describe("getOutputTokens - issue #3890", () => {
  it("Claude-format usage {output_tokens: 100} displays 100, not 0", () => {
    expect(getOutputTokens({ input_tokens: 50, output_tokens: 100 })).toBe(100);
  });

  it("OpenAI-format usage {completion_tokens: 100} still displays 100", () => {
    expect(getOutputTokens({ prompt_tokens: 50, completion_tokens: 100 })).toBe(100);
  });

  it("missing/empty tokens -> 0, no throw", () => {
    expect(getOutputTokens(undefined)).toBe(0);
    expect(getOutputTokens(null)).toBe(0);
    expect(getOutputTokens({})).toBe(0);
    expect(() => getOutputTokens(undefined).toLocaleString()).not.toThrow();
  });

  it("input helper unchanged: Claude input_tokens fallback still works", () => {
    expect(getInputTokens({ input_tokens: 50 })).toBe(50);
  });
});

describe("fmtCompactTokens - issue #5670", () => {
  it("formats zero, nullish, and small counts cleanly", () => {
    expect(fmtCompactTokens(0)).toBe("0");
    expect(fmtCompactTokens(null)).toBe("0");
    expect(fmtCompactTokens(undefined)).toBe("0");
    expect(fmtCompactTokens(842)).toBe("842");
  });

  it("formats thousands and millions with one decimal place", () => {
    expect(fmtCompactTokens(1000)).toBe("1.0K");
    expect(fmtCompactTokens(15_400)).toBe("15.4K");
    expect(fmtCompactTokens(550_000_000)).toBe("550.0M");
  });

  it("formats billions and trillions instead of 4+ digit M strings that clip on YAxis", () => {
    expect(fmtCompactTokens(1_000_000_000)).toBe("1.0B");
    expect(fmtCompactTokens(1_100_000_000)).toBe("1.1B");
    expect(fmtCompactTokens(1_650_000_000)).toBe("1.6B");
    expect(fmtCompactTokens(2_200_000_000)).toBe("2.2B");
    expect(fmtCompactTokens(1_250_000_000_000)).toBe("1.3T");
  });

  it("promotes boundary values that round to 1000.0 into the next unit", () => {
    expect(fmtCompactTokens(999_950)).toBe("1.0M");
    expect(fmtCompactTokens(999_950_000)).toBe("1.0B");
    expect(fmtCompactTokens(999_950_000_000)).toBe("1.0T");
  });
});
