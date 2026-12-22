import { describe, expect, it, vi } from "vitest";
import { GithubExecutor } from "../../open-sse/executors/github.js";
import { BaseExecutor } from "../../open-sse/executors/base.js";
import {
  FusionSessionStore,
  createFusionDecision,
  extractFusionTurn,
  fusionAnchorCadence,
  isFusionModel,
  fusionDriftPrompt,
  parseFusionDriftControls,
  routeFusionTurn,
  shouldFusionEscalate,
} from "../../open-sse/executors/githubFusion.js";
import { isValidModel } from "../../open-sse/config/providerModels.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";

const scores = { code_gen: 1, debugging: 1, reasoning: 1, tool_use: 1 };

function decision(id, overrides = {}) {
  return createFusionDecision({
    session_token: `session-${id}`,
    selected_model: { id, name: id },
    expires_at: Math.floor(Date.now() / 1000) + 86400,
    hydra_scores: scores,
    multi_turn_mode: "model_cards",
    multi_turn: {
      enabled: true,
      initial_skip: 2,
      context_window: 2,
      backoff_coefficient: 2,
      max_skip: 8,
      anchor_skip: 0,
      escalate_threshold: 2,
      sigma: { code_gen: 0.01, debugging: 0.01, reasoning: 0.01, tool_use: 0.01 },
    },
    ...overrides,
  });
}

function turn(text, n = 1) {
  return {
    isNewUserTurn: true,
    turnKey: `turn-${n}:${text}`,
    prompt: text,
    entries: Array.from({ length: n }, (_, i) => (i === n - 1 ? text : `turn ${i + 1}`)),
    hasImage: false,
  };
}

describe("GitHub Fusion model wiring", () => {
  it("registers the virtual model and gives it reasoning capabilities", () => {
    expect(isValidModel("gh", "fusion")).toBe(true);
    expect(isFusionModel("fusion")).toBe(true);
    expect(isFusionModel("fusion(high)")).toBe(true);
    const caps = getCapabilitiesForModel("github", "fusion");
    expect(caps.reasoning).toBe(true);
    expect(caps.vision).toBe(true);
    expect(caps.thinkingFormat).toBe("openai");
  });
});

describe("extractFusionTurn", () => {
  it("detects a new user turn and image input", () => {
    const t = extractFusionTurn({ messages: [
      { role: "user", content: [{ type: "text", text: "look" }, { type: "image_url", image_url: { url: "x" } }] },
    ] });
    expect(t.isNewUserTurn).toBe(true);
    expect(t.prompt).toBe("look");
    expect(t.hasImage).toBe(true);
  });

  it("treats tool results as continuations, not new user turns", () => {
    const t = extractFusionTurn({ messages: [
      { role: "user", content: "do it" },
      { role: "assistant", content: null, tool_calls: [{ id: "1", type: "function", function: { name: "x", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "1", content: "result" },
    ] });
    expect(t.isNewUserTurn).toBe(false);
    expect(t.prompt).toBe("do it");
  });

  it("does not inherit the previous user's prompt for an image-only turn", () => {
    const t = extractFusionTurn({ messages: [
      { role: "user", content: "previous" },
      { role: "assistant", content: "ok" },
      { role: "user", content: [{ type: "image_url", image_url: { url: "x" } }] },
    ] });
    expect(t.isNewUserTurn).toBe(true);
    expect(t.hasImage).toBe(true);
    expect(t.prompt).toBe("");
  });

  it("does not count a Claude-style tool_result user message as real user text", () => {
    const t = extractFusionTurn({ messages: [
      { role: "user", content: "do it" },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "1", content: "ok" }] },
    ] });
    expect(t.isNewUserTurn).toBe(false);
    expect(t.prompt).toBe("do it");
  });
});

describe("Fusion multi-turn cadence", () => {
  it("anchors, skips turns inside the window, and does not re-route continuations", async () => {
    const state = { decision: null, fusion: null, lastTurnKey: "", lastUsedAt: 0 };
    const anchor = decision("gpt-6-luna");
    const callAuto = vi.fn(async () => anchor);

    const first = await routeFusionTurn({ state, turn: turn("one", 1), callAuto });
    expect(first.decision.modelId).toBe("gpt-6-luna");
    expect(callAuto).toHaveBeenCalledTimes(1);
    expect(callAuto.mock.calls[0][0].multiTurn).toEqual({ routing_intent: "anchor", turns_since_anchor: 0 });
    expect(state.fusion.nextCheckAt).toBe(1);

    const drift = decision("gpt-6-luna", { hydra_scores: scores });
    callAuto.mockResolvedValueOnce(drift);
    const second = await routeFusionTurn({ state, turn: turn("two", 2), callAuto });
    expect(callAuto).toHaveBeenCalledTimes(2);
    expect(callAuto.mock.calls[1][0].multiTurn.routing_intent).toBe("drift_check");
    expect(second.decision.modelId).toBe("gpt-6-luna");
    expect(state.fusion.turnsSinceAnchor).toBe(1);
    expect(state.fusion.nextCheckAt).toBe(4);

    const third = await routeFusionTurn({ state, turn: turn("three", 3), callAuto });
    expect(callAuto).toHaveBeenCalledTimes(2);
    expect(third.decision.modelId).toBe("gpt-6-luna");

    const continuation = await routeFusionTurn({
      state,
      turn: { isNewUserTurn: false, turnKey: "tool", prompt: "three", entries: [], hasImage: false },
      callAuto,
    });
    expect(callAuto).toHaveBeenCalledTimes(2);
    expect(continuation.note).toBe("continuation");
  });

  it("escalates when enough capability scores rise", async () => {
    const state = { decision: decision("gpt-6-luna"), fusion: null, lastTurnKey: "", lastUsedAt: 0 };
    state.fusion = fusionAnchorCadence(state.decision);
    const higher = {
      ...decision("gpt-6.1-sol"),
      hydraScores: { code_gen: 2, debugging: 2, reasoning: 1.1, tool_use: 1 },
      expiresAtMs: Date.now() + 86400_000,
    };
    const callAuto = vi.fn(async () => higher);
    const routed = await routeFusionTurn({ state, turn: turn("hard", 2), callAuto });
    expect(routed.decision.modelId).toBe("gpt-6.1-sol");
    expect(routed.note).toBe("escalated");
    expect(state.fusion.turnsSinceAnchor).toBe(0);
  });

  it("forces a drift check after the client compacts the history", async () => {
    const state = { decision: decision("gpt-6-luna"), fusion: null, lastTurnKey: "", lastUsedAt: 0 };
    state.fusion = fusionAnchorCadence(state.decision);
    state.fusion.nextCheckAt = 100;
    state.lastMessageCount = 20;
    const callAuto = vi.fn(async () => decision("gpt-6-luna"));
    await routeFusionTurn({
      state,
      turn: { ...turn("compacted", 2), messageCount: 5 },
      callAuto,
    });
    expect(callAuto).toHaveBeenCalledTimes(1);
    expect(callAuto.mock.calls[0][0].multiTurn.routing_intent).toBe("drift_check");
  });

  it("propagates an aborted drift check instead of swallowing it", async () => {
    const state = { decision: decision("gpt-6-luna"), fusion: null, lastTurnKey: "", lastUsedAt: 0 };
    state.fusion = fusionAnchorCadence(state.decision);
    const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
    const callAuto = vi.fn(async () => { throw abort; });
    await expect(routeFusionTurn({ state, turn: turn("aborted", 2), callAuto })).rejects.toBe(abort);
  });

  it("keeps the anchor when a drift check times out", async () => {
    const state = { decision: decision("gpt-6-luna"), fusion: null, lastTurnKey: "", lastUsedAt: 0 };
    state.fusion = fusionAnchorCadence(state.decision);
    const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
    const callAuto = vi.fn(async () => { throw timeout; });
    const routed = await routeFusionTurn({ state, turn: turn("timeout", 2), callAuto });
    expect(routed.note).toBe("check failed, kept");
    expect(routed.decision.modelId).toBe("gpt-6-luna");
    expect(state.fusion.turnsSinceAnchor).toBe(1);
  });

  it("re-anchors every turn when the server does not offer drift controls", async () => {
    const state = { decision: null, fusion: null, lastTurnKey: "", lastUsedAt: 0 };
    const plain = decision("gpt-6-luna", { multi_turn_mode: undefined });
    const callAuto = vi.fn(async () => plain);
    await routeFusionTurn({ state, turn: turn("one", 1), callAuto });
    await routeFusionTurn({ state, turn: turn("two", 2), callAuto });
    expect(callAuto).toHaveBeenCalledTimes(2);
    expect(state.decision.driftControls).toBeUndefined();
  });
});

describe("FusionSessionStore", () => {
  it("refreshes LRU order and evicts the least recently used entry", () => {
    const store = new FusionSessionStore({ ttlMs: 60_000, maxEntries: 2 });
    store.set("a", { lastUsedAt: 0 });
    store.set("b", { lastUsedAt: 0 });
    expect(store.get("a")).toBeDefined();
    store.set("c", { lastUsedAt: 0 });
    expect(store.get("a")).toBeDefined();
    expect(store.get("b")).toBeUndefined();
    expect(store.get("c")).toBeDefined();
  });

  it("drops expired entries on get and set", () => {
    const store = new FusionSessionStore({ ttlMs: 1, maxEntries: 2 });
    store.set("old", { lastUsedAt: 0 });
    store.entries.get("old").lastUsedAt = Date.now() - 100;
    expect(store.get("old")).toBeUndefined();
    store.set("expired", { lastUsedAt: 0 });
    store.entries.get("expired").lastUsedAt = Date.now() - 100;
    store.set("fresh", { lastUsedAt: 0 });
    expect(store.entries.has("expired")).toBe(false);
    expect(store.get("fresh")).toBeDefined();
  });
});

describe("Fusion decision parsing", () => {
  it("parses model_cards controls and scores", () => {
    const d = decision("gpt-6-luna");
    expect(d.sessionToken).toBe("session-gpt-6-luna");
    expect(d.driftControls.initialSkip).toBe(2);
    expect(d.hydraScores.code_gen).toBe(1);
  });

  it("rejects incomplete or unexpected controls", () => {
    expect(parseFusionDriftControls({ multi_turn_mode: "model_cards" })).toBeUndefined();
    expect(parseFusionDriftControls({
      multi_turn_mode: "model_cards",
      hydra_scores: scores,
      multi_turn: { enabled: true, initial_skip: 2, context_window: 2, backoff_coefficient: 2, max_skip: 8, anchor_skip: 1, escalate_threshold: 2, sigma: scores },
    })).toBeUndefined();
    expect(parseFusionDriftControls({
      multi_turn_mode: "model_cards",
      hydra_rl_multi_turn: { unexpected: true },
      hydra_scores: scores,
      multi_turn: { enabled: true, initial_skip: 2, context_window: 2, backoff_coefficient: 2, max_skip: 8, anchor_skip: 0, escalate_threshold: 2, sigma: scores },
    })).toBeUndefined();
  });

  it("only escalates on the configured number of raised dimensions", () => {
    const anchor = decision("gpt-6-luna");
    const drift = { ...anchor, hydraScores: { code_gen: 2, debugging: 1.5, reasoning: 1, tool_use: 1 } };
    expect(shouldFusionEscalate(anchor, drift)).toBe(true);
    const one = { ...anchor, hydraScores: { code_gen: 2, debugging: 1, reasoning: 1, tool_use: 1 } };
    expect(shouldFusionEscalate(anchor, one)).toBe(false);
  });

  it("builds a truncated, bounded drift prompt", () => {
    const text = "x".repeat(5000);
    const out = fusionDriftPrompt(["old", text, "new"], { contextWindow: 1 });
    expect(out).toContain("x".repeat(1022));
    expect(out.startsWith("old")).toBe(false);
    expect(out.endsWith("new")).toBe(true);
  });
});

describe("GithubExecutor Fusion branch", () => {
  it("routes fusion through /auto then /responses with the session token", async () => {
    const exec = new GithubExecutor();
    const anchor = decision("gpt-6-luna");
    exec.fetchFusionDecision = vi.fn(async () => anchor);
    exec.executeWithResponsesEndpoint = vi.fn(async () => ({ response: { status: 200 }, url: "u", headers: {}, transformedBody: {} }));

    const result = await exec.execute({
      model: "fusion",
      body: { messages: [{ role: "user", content: "hi" }] },
      stream: true,
      credentials: { connectionId: "conn-1", copilotToken: "token", rawHeaders: { "x-session-id": "session-1" } },
      log: { info: vi.fn(), warn: vi.fn() },
    });

    expect(result.response.status).toBe(200);
    expect(exec.fetchFusionDecision).toHaveBeenCalledTimes(1);
    expect(exec.fetchFusionDecision.mock.calls[0][0].prompt).toBe("hi");
    expect(exec.executeWithResponsesEndpoint).toHaveBeenCalledWith(expect.objectContaining({
      model: "gpt-6-luna",
      extraHeaders: expect.objectContaining({
        "Copilot-Session-Token": "session-gpt-6-luna",
        "x-github-api-version": "2026-08-01",
      }),
    }));
  });

  it("redacts authorization and session-token headers from returned metadata", async () => {
    const exec = new GithubExecutor();
    exec.fetchFusionDecision = vi.fn(async () => decision("gpt-6-luna"));
    exec.executeWithResponsesEndpoint = vi.fn(async () => ({
      response: { status: 200 }, url: "u",
      headers: { Authorization: "Bearer secret", "Copilot-Session-Token": "session-secret", "content-type": "application/json" },
      transformedBody: {},
    }));
    const result = await exec.execute({
      model: "fusion",
      body: { messages: [{ role: "user", content: "hi" }] },
      stream: true,
      credentials: { connectionId: "conn-1", copilotToken: "token", rawHeaders: { "x-session-id": "session-1" } },
      log: { info: vi.fn(), warn: vi.fn() },
    });
    expect(result.headers.Authorization).toBe("[REDACTED]");
    expect(result.headers["Copilot-Session-Token"]).toBe("[REDACTED]");
    expect(result.headers["content-type"]).toBe("application/json");
  });

  it("drops the cached route when /responses rejects the session", async () => {
    const exec = new GithubExecutor();
    const anchor = decision("gpt-6-luna");
    exec.fetchFusionDecision = vi.fn(async () => anchor);
    exec.executeWithResponsesEndpoint = vi.fn(async () => ({ response: { status: 401 }, url: "u", headers: {}, transformedBody: {} }));
    await exec.execute({
      model: "fusion",
      body: { messages: [{ role: "user", content: "hi" }] },
      stream: true,
      credentials: { connectionId: "conn-1", copilotToken: "token", rawHeaders: { "x-session-id": "session-1" } },
      log: { info: vi.fn(), warn: vi.fn() },
    });
    expect(exec.fusionSessions.get("conn-1:session-1")).toBeUndefined();
  });

  it("does not share fusion state without an explicit client session", async () => {
    const exec = new GithubExecutor();
    exec.fetchFusionDecision = vi.fn(async () => decision("gpt-6-luna"));
    exec.executeWithResponsesEndpoint = vi.fn(async () => ({
      response: { status: 200 }, url: "u", headers: {}, transformedBody: {},
    }));
    const run = (text) => exec.execute({
      model: "fusion",
      body: { messages: [{ role: "user", content: text }] },
      stream: true,
      credentials: { connectionId: "conn-1", copilotToken: "token", rawHeaders: {} },
      providerSessionId: "conn-1",
      log: { info: vi.fn(), warn: vi.fn() },
    });
    await run("first conversation");
    await run("second conversation");
    expect(exec.fetchFusionDecision).toHaveBeenCalledTimes(2);
    expect(exec.fusionSessions.entries.size).toBe(0);
  });

  it("routes a non-Responses/non-Claude selection through the chat completions executor", async () => {
    const exec = new GithubExecutor();
    exec.fetchFusionDecision = vi.fn(async () => decision("gemini-3.8-flash"));
    const spy = vi.spyOn(BaseExecutor.prototype, "execute").mockResolvedValue({
      response: { status: 200 }, url: "u", headers: {}, transformedBody: {},
    });
    try {
      const result = await exec.execute({
        model: "fusion",
        body: { model: "fusion", messages: [{ role: "user", content: "hi" }] },
        stream: true,
        credentials: { connectionId: "conn-1", copilotToken: "token", rawHeaders: { "x-session-id": "session-1" } },
        log: { info: vi.fn(), warn: vi.fn() },
      });
      expect(result.response.status).toBe(200);
      expect(spy).toHaveBeenCalledWith(expect.objectContaining({
        model: "gemini-3.8-flash",
        body: expect.objectContaining({ model: "gemini-3.8-flash" }),
        providerOverrides: expect.objectContaining({
          headers: expect.objectContaining({
            "Copilot-Session-Token": "session-gemini-3.8-flash",
            "x-github-api-version": "2026-08-01",
          }),
        }),
      }));
    } finally {
      spy.mockRestore();
    }
  });
});
