import { describe, it, expect } from "vitest";
import { filterToOpenAIFormat } from "open-sse/translator/formats/openai.js";
import { DefaultExecutor } from "open-sse/executors/default.js";

describe("OpenAI System Message Folding & Normalization", () => {
  it("keeps a single leading system message at index 0", () => {
    const body = {
      messages: [
        { role: "system", content: "Initial prompt" },
        { role: "user", content: "Hello" }
      ]
    };
    const out = filterToOpenAIFormat(body);
    expect(out.messages.length).toBe(2);
    expect(out.messages[0].role).toBe("system");
    expect(out.messages[0].content).toBe("Initial prompt");
    expect(out.messages[1].role).toBe("user");
  });

  it("merges multiple leading system messages into a single system message at index 0", () => {
    const body = {
      messages: [
        { role: "system", content: "Prompt 1" },
        { role: "system", content: "Prompt 2" },
        { role: "user", content: "Hello" }
      ]
    };
    const out = filterToOpenAIFormat(body);
    expect(out.messages.length).toBe(2);
    expect(out.messages[0].role).toBe("system");
    expect(out.messages[0].content).toBe("Prompt 1\n\nPrompt 2");
    expect(out.messages[1].role).toBe("user");
  });

  it("folds mid-conversation system messages into the preceding user message", () => {
    const body = {
      messages: [
        { role: "user", content: "Hello" },
        { role: "assistant", content: "Hi" },
        { role: "user", content: "Do work" },
        { role: "system", content: "Remember STYLE.md rules" }
      ]
    };
    const out = filterToOpenAIFormat(body);
    expect(out.messages.length).toBe(3);
    expect(out.messages[0].role).toBe("user");
    expect(out.messages[1].role).toBe("assistant");
    expect(out.messages[2].role).toBe("user");
    expect(out.messages[2].content).toContain("Do work");
    expect(out.messages[2].content).toContain("[System Instruction]\nRemember STYLE.md rules");
    expect(out.messages.every((m, idx) => idx === 0 || m.role !== "system")).toBe(true);
  });

  it("converts mid-conversation system message to a user turn when following an assistant message", () => {
    const body = {
      messages: [
        { role: "system", content: "You are an assistant." },
        { role: "user", content: "Hello" },
        { role: "assistant", content: "Hi" },
        { role: "system", content: "Read BOOT.md" }
      ]
    };
    const out = filterToOpenAIFormat(body);
    expect(out.messages[0].role).toBe("system");
    expect(out.messages[1].role).toBe("user");
    expect(out.messages[2].role).toBe("assistant");
    expect(out.messages[3].role).toBe("user");
    expect(out.messages[3].content).toBe("[System Instruction]\nRead BOOT.md");
    // Strictly verify no system message at index > 0
    for (let i = 1; i < out.messages.length; i++) {
      expect(out.messages[i].role).not.toBe("system");
    }
  });

  it("DefaultExecutor also folds mid-conversation system messages for openai-compatible providers", () => {
    const executor = new DefaultExecutor("openai-compatible-chat-test");
    const body = {
      messages: [
        { role: "user", content: "First" },
        { role: "system", content: "Mid-system" }
      ]
    };
    const transformed = executor.transformRequest("DeepSeek-V4-Flash", body);
    expect(transformed.messages.every((m, idx) => idx === 0 || m.role !== "system")).toBe(true);
    expect(transformed.messages[0].role).toBe("user");
    expect(transformed.messages[0].content).toContain("Mid-system");
  });
});
