import { describe, expect, it } from "vitest";
import { buildResponseDetail } from "../../open-sse/handlers/chatCore/requestDetail.js";

describe("buildResponseDetail", () => {
  it("keeps single-choice details unchanged without a choices array", () => {
    const detail = buildResponseDetail({
      choices: [{
        index: 0,
        message: { role: "assistant", content: "hello", reasoning_content: "thinking" },
        finish_reason: "stop",
      }],
    });

    expect(detail).toEqual({
      content: "hello",
      thinking: "thinking",
      finish_reason: "stop",
    });
  });

  it("includes sorted independent choices for n>1 responses", () => {
    const detail = buildResponseDetail({
      choices: [
        { index: 1, message: { content: "beta", reasoning_content: "rb" }, finish_reason: "length" },
        { index: 0, message: { content: "alpha", reasoning_content: "ra" }, finish_reason: "stop" },
      ],
    });

    expect(detail).toEqual({
      content: "alpha",
      thinking: "ra",
      finish_reason: "stop",
      choices: [
        { index: 0, content: "alpha", thinking: "ra", finish_reason: "stop" },
        { index: 1, content: "beta", thinking: "rb", finish_reason: "length" },
      ],
    });
  });

  it("keeps top-level content fallback for Claude-style responses", () => {
    expect(buildResponseDetail({ content: "hello", reasoning_content: "thinking" })).toEqual({
      content: "hello",
      thinking: "thinking",
      finish_reason: "unknown",
    });
    expect(buildResponseDetail(null)).toEqual({});
  });
});
