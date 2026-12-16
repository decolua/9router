import { describe, it, expect } from "vitest";
import { PROVIDERS } from "open-sse/config/providers.js";
import { getExecutor } from "open-sse/executors/index.js";

const ID = "workbuddy-cli";
const headers = () =>
  getExecutor(ID).buildHeaders({ apiKey: "TESTKEY" }, true, PROVIDERS[ID].baseUrl, "deepseek-v4.1-flash", {});

describe("workbuddy-cli provider", () => {
  it("is API-key only on the intl gateway", () => {
    expect(PROVIDERS[ID].baseUrl).toBe("https://www.workbuddy.ai/v2/chat/completions");
  });

  it("sends the official CLI identity and keeps the bearer key", () => {
    const h = headers();
    expect(h["User-Agent"]).toBe("CLI/2.191.3 CodeBuddy/2.191.3");
    expect(h["X-IDE-Type"]).toBe("CLI");
    expect(h["X-Agent-Core"]).toBe("agent-cli");
    expect(h.Authorization).toBe("Bearer TESTKEY");
  });

  it("uses message id == request id and fresh ids per request", () => {
    const a = headers();
    const b = headers();
    expect(a["X-Request-ID"]).toBe(a["X-Conversation-Message-ID"]);
    expect(a["X-Conversation-Request-ID"]).not.toBe(a["X-Request-ID"]);
    expect(a["X-Request-ID"]).not.toBe(b["X-Request-ID"]);
  });

  it("adds the CLI kernel body fields", () => {
    const body = getExecutor(ID).transformRequest("deepseek-v4.1-flash", { messages: [{ role: "user", content: "hi" }] }, true, { apiKey: "k" });
    expect(body.stream_options).toEqual({ include_usage: true });
    expect(body.cache_retention).toBe("long");
    expect(body.reasoning_summary).toBe("auto");
    expect(JSON.parse(body.extra_vars.harnessMetadata).harnessVersion).toBe("2.191.3");
  });

  it("maps 11140 (account restricted) to a plain 403", () => {
    const body = JSON.stringify({ code: 11140, msg: "request illegal", displayMsg: { en: "Your account has been restricted due to unusual activity" } });
    const r = getExecutor(ID).parseError({ status: 403 }, body);
    expect(r.status).toBe(403);
    expect(r.message).toMatch(/restricted/);
  });
});

import workbuddyCliOAuth from "@/lib/oauth/providers/workbuddy-cli.js";
import { refreshWorkbuddyCliToken } from "open-sse/services/tokenRefresh/providers.js";

describe("workbuddy-cli login", () => {
  it("uses the WorkBuddy plugin-auth endpoints as a device flow", () => {
    expect(workbuddyCliOAuth.flowType).toBe("device_code");
    expect(workbuddyCliOAuth.config.stateUrl).toBe("https://www.workbuddy.ai/v2/plugin/auth/state");
    expect(workbuddyCliOAuth.config.platform).toBe("CLI");
  });

  it("refresh returns null without a refresh token", async () => {
    expect(await refreshWorkbuddyCliToken("", null)).toBeNull();
  });
});
