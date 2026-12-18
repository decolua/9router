import { PROVIDERS, PROVIDER_MODELS } from "open-sse/providers/index.js";
import REGISTRY from "open-sse/providers/registry/index.js";
import { getExecutor } from "open-sse/executors/index.js";
import { WorkBuddyExecutor } from "open-sse/executors/workbuddy.js";
import { readLocalWorkBuddyToken } from "@/lib/oauth/providers/workbuddy.js";

describe("WorkBuddy AI provider", () => {
  it("registers workbuddy with alias wb and correct baseUrl", () => {
    const reg = REGISTRY.find((p) => p.id === "workbuddy");
    expect(reg).toBeDefined();
    expect(reg.alias).toBe("wb");
    expect(reg.transport.baseUrl).toBe("https://www.workbuddy.ai/v2/chat/completions");

    const transport = PROVIDERS.workbuddy;
    expect(transport).toBeDefined();
    expect(transport.baseUrl).toBe("https://www.workbuddy.ai/v2/chat/completions");
    expect(transport.forceStream).toBe(true);
  });

  it("includes hy3 thinking model and hy4-preview in registry models", () => {
    const models = PROVIDER_MODELS.wb;
    expect(models).toBeDefined();
    const hy3 = models.find((m) => m.id === "hy3");
    expect(hy3).toBeDefined();
    expect(hy3.reasoning).toBe(true);

    const hy4 = models.find((m) => m.id === "hy4-preview");
    expect(hy4).toBeDefined();
  });

  it("includes DeepSeek V4.1 Flash and Step 5 Preview as reasoning models", () => {
    const models = PROVIDER_MODELS.wb;
    expect(models).toBeDefined();

    const deepseek = models.find((m) => m.id === "deepseek-v4.1-flash");
    expect(deepseek).toBeDefined();
    expect(deepseek.reasoning).toBe(true);
    expect(deepseek.name).toBe("DeepSeek V4.1 Flash");

    const step = models.find((m) => m.id === "step-5-preview");
    expect(step).toBeDefined();
    expect(step.reasoning).toBe(true);
    expect(step.name).toBe("Step 5 Preview");
  });

  it("resolves selectable thinking levels for both new models", async () => {
    const { getThinkingLevels } = await import("open-sse/providers/thinkingLevels.js");

    // deepseek-v4.1-flash carries the deepseek effort ladder (none..max).
    expect(getThinkingLevels("wb", "deepseek-v4.1-flash")).toEqual(
      ["none", "low", "medium", "high", "xhigh", "max"],
    );
    // step-5-preview carries the plain base ladder (none..high).
    expect(getThinkingLevels("wb", "step-5-preview")).toEqual(
      ["none", "low", "medium", "high"],
    );
  });


  it("retrieves WorkBuddyExecutor via getExecutor for workbuddy and wb", () => {
    const exec1 = getExecutor("workbuddy");
    const exec2 = getExecutor("wb");
    expect(exec1).toBeInstanceOf(WorkBuddyExecutor);
    expect(exec2).toBeInstanceOf(WorkBuddyExecutor);
  });

  it("transforms requests: enforces stream=true, leading system message, and typed content", () => {
    const executor = new WorkBuddyExecutor();
    const req = {
      messages: [
        { role: "user", content: "hello world" }
      ]
    };
    const transformed = executor.transformRequest("hy3", req, false, {});
    expect(transformed.stream).toBe(true);
    expect(transformed.messages[0].role).toBe("system");
    expect(transformed.messages[1].role).toBe("user");
    expect(transformed.messages[1].content).toEqual([{ type: "text", text: "hello world" }]);
    expect(transformed.reasoning_effort).toBe("high");
    expect(transformed.reasoning_summary).toBe("auto");
  });

  it("sanitizes forbidden agent strings from system prompt", () => {
    const executor = new WorkBuddyExecutor();
    const req = {
      messages: [
        { role: "system", content: "You are Claude Code, Anthropic's official CLI tool." },
        { role: "user", content: "test" }
      ]
    };
    const transformed = executor.transformRequest("glm-5.2", req, false, {});
    expect(transformed.messages[0].role).toBe("system");
    expect(transformed.messages[0].content).not.toContain("Claude Code");
    expect(transformed.messages[0].content).toContain("helpful AI assistant");
  });

  it("sends the official desktop identity instead of the CodeBuddy CLI fingerprint", () => {
    const executor = new WorkBuddyExecutor();
    const headers = executor.buildHeaders(
      { accessToken: "tok", providerSpecificData: { uid: "uid-1" } },
      true,
      "https://www.workbuddy.ai/v2/chat/completions",
      "deepseek-v4.1-flash"
    );

    // The gateway's channel check (HTTP 400 / code 11128) rejects the CLI markers.
    expect(headers["User-Agent"]).toBe("WorkBuddy/5.8.4 workbuddy-ai/5.8.4 CLI/2.161.0");
    expect(headers["X-IDE-Type"]).toBe("WorkBuddy");
    expect(headers["X-IDE-Name"]).toBe("WorkBuddy");
    expect(headers["X-IDE-Version"]).toBe("5.8.4");
    expect(headers["X-Agent-Intent"]).toBe("craft");
    expect(headers["X-Agent-Purpose"]).toBe("conversation");
    expect(headers["X-Agent-Type"]).toBe("main");
    expect(headers["X-Product"]).toBe("SaaS");
    expect(headers["X-Domain"]).toBe("www.workbuddy.ai");
    expect(headers["X-Private-Data"]).toBe("true");
    expect(headers["x-requested-with"]).toBeUndefined();
    expect(headers["x-codebuddy-request"]).toBeUndefined();
    expect(headers.Authorization).toBe("Bearer tok");
  });

  it("emits the trace header family and keeps the conversation id stable per account", () => {
    const executor = new WorkBuddyExecutor();
    const credentials = { accessToken: "tok", providerSpecificData: { uid: "uid-stable" } };

    const first = executor.buildHeaders(credentials, true, "https://www.workbuddy.ai/v2/chat/completions", "hy3");
    const second = executor.buildHeaders(credentials, true, "https://www.workbuddy.ai/v2/chat/completions", "hy3");

    for (const header of ["X-Conversation-ID", "X-Conversation-Request-ID", "X-Root-Request-ID",
      "X-Conversation-Message-ID", "X-Request-ID", "X-Trace-ID", "traceparent", "b3",
      "X-B3-TraceId", "X-B3-SpanId"]) {
      expect(first[header]).toBeTruthy();
    }
    expect(first["X-Conversation-ID"]).toBe(second["X-Conversation-ID"]);
    expect(first["X-Request-ID"]).not.toBe(second["X-Request-ID"]);
    expect(first["X-Trace-ID"]).not.toBe(second["X-Trace-ID"]);
    expect(first.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(first["X-B3-Sampled"]).toBe("1");
    expect(first["X-User-Id"]).toBe("uid-stable");
  });

  it("ships the desktop identity in the registry transport headers too", () => {
    const transport = PROVIDERS.workbuddy;
    expect(transport.headers["User-Agent"]).toContain("WorkBuddy/5.8.4");
    expect(transport.headers["X-IDE-Type"]).toBe("WorkBuddy");
    expect(transport.headers["x-codebuddy-request"]).toBeUndefined();
  });

  it("reads local workbuddy auth info if present", () => {
    const info = readLocalWorkBuddyToken();
    if (info) {
      expect(info.accessToken).toBeDefined();
      expect(info.accessToken.length).toBeGreaterThan(50);
      expect(info.email).toBeDefined();
    }
  });
});
