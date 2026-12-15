import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: vi.fn(),
}));

import { proxyAwareFetch } from "../../open-sse/utils/proxyFetch.js";
import { GithubExecutor } from "../../open-sse/executors/github.js";

const credentials = { connectionId: "conn", copilotToken: "token" };

describe("GithubExecutor.fetchFusionDecision", () => {
  beforeEach(() => proxyAwareFetch.mockReset());

  it("posts the anchor request to /auto with the Fusion headers and body", async () => {
    proxyAwareFetch.mockResolvedValue(new Response(JSON.stringify({
      session_token: "session",
      selected_model: { id: "gpt-6-luna" },
      expires_at: Math.floor(Date.now() / 1000) + 3600,
    }), { status: 200, headers: { "content-type": "application/json" } }));

    const exec = new GithubExecutor();
    const decision = await exec.fetchFusionDecision({
      credentials,
      prompt: "hello",
      hasImage: true,
      multiTurn: { routing_intent: "anchor", turns_since_anchor: 0 },
    });

    expect(decision.modelId).toBe("gpt-6-luna");
    const [url, init] = proxyAwareFetch.mock.calls[0];
    expect(url).toBe("https://api.githubcopilot.com/auto");
    expect(init.headers["x-github-api-version"]).toBe("2026-08-01");
    expect(init.headers["anthropic-version"]).toBeUndefined();
    expect(init.headers.Accept).toBe("application/json");
    const body = JSON.parse(init.body);
    expect(body).toMatchObject({
      prompt: "hello", tier: "balance", fusion: true, hydra_rl_multi_turn: {}, has_image: true,
      multi_turn: { routing_intent: "anchor", turns_since_anchor: 0 },
    });
  });

  it("turns a malformed 200 response into a clean 502", async () => {
    proxyAwareFetch.mockResolvedValue(new Response("not json", { status: 200 }));
    const exec = new GithubExecutor();
    await expect(exec.fetchFusionDecision({
      credentials, prompt: "hello", hasImage: false,
    })).rejects.toMatchObject({ response: { status: 502 } });
  });
});
