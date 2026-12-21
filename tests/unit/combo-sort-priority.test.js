import { describe, it, expect } from "vitest";
import {
  compareModelStrength,
  healthStateOrder,
  modelStrengthRank,
  sortComboModels,
} from "@/shared/utils/modelPriority.js";
import { classifyFailure, classifyProbe, collapseProviderFailures, isNotFoundError } from "@/shared/utils/comboProbe.js";

describe("model strength ordering (Sort priority list)", () => {
  it("keeps the operator's family order: DeepSeek, MiMo, GLM, GLM Flash", () => {
    const deepseek = modelStrengthRank("oc/deepseek-v4.1-flash-free");
    const mimo = modelStrengthRank("oc/mimo-v2.6-flash-free");
    const glm = modelStrengthRank("vy/glm-5.3");
    const glmFlash = modelStrengthRank("vy/glm-5.3-flash");
    expect(deepseek).toBeLessThan(mimo);
    expect(mimo).toBeLessThan(glm);
    expect(glm).toBeLessThan(glmFlash);
  });

  it("ranks a bigger sibling above a smaller variant of the same family", () => {
    expect(modelStrengthRank("z-ai/glm-5.3-max")).toBeLessThan(modelStrengthRank("z-ai/glm-5.3-flash-max"));
    expect(modelStrengthRank("z-ai/glm-5.3-flash-max")).toBeLessThan(modelStrengthRank("z-ai/glm-5.3-flash"));
  });

  it("puts frontier chat models above utility and tiny models", () => {
    const opus = modelStrengthRank("ag/claude-opus-5-5-medium");
    const gemma = modelStrengthRank("nim/google/gemma-2b");
    const embedding = modelStrengthRank("nim/nvidia/nvclip");
    expect(opus).toBeLessThan(gemma);
    expect(gemma).toBeLessThan(embedding);
  });

  it("ranks an unknown large model above an unknown small one", () => {
    expect(modelStrengthRank("x/brand-new-405b")).toBeLessThan(modelStrengthRank("x/brand-new-3b"));
  });

  it("ignores the provider prefix and the :free tag", () => {
    expect(modelStrengthRank("nim/deepseek-ai/deepseek-v4.1-flash"))
      .toBe(modelStrengthRank("oc/deepseek-v4.1-flash-free:free"));
  });

  it("is stable for equal ranks", () => {
    expect(compareModelStrength("a/same-model", "b/same-model")).toBe(0);
  });
});

describe("model identity normalization", () => {
  it("ranks a catalog id (provider:model) like its combo form (provider/model)", () => {
    expect(modelStrengthRank("azure:claude-opus-4.8"))
      .toBe(modelStrengthRank("azure/claude-opus-4.8"));
    expect(modelStrengthRank("z-ai:glm-5.2"))
      .toBe(modelStrengthRank("z-ai/glm-5.2"));
  });

  it("ignores a region, a vendor prefix and a double dash", () => {
    const opus = modelStrengthRank("claude-opus-4.8");
    expect(modelStrengthRank("anthropic--claude-4.8-opus")).toBe(opus);
    expect(modelStrengthRank("apac.anthropic.claude-opus-4.8")).toBe(opus);
    expect(modelStrengthRank("us.anthropic.claude-opus-4-8-v1")).toBe(opus);
  });

  it("accepts the version separators the catalog mixes", () => {
    expect(modelStrengthRank("glm-5p3-flash")).toBe(modelStrengthRank("glm-5.3-flash"));
    expect(modelStrengthRank("glm5.3-flash")).toBe(modelStrengthRank("glm-5.3-flash"));
    expect(modelStrengthRank("mimo-v2-6-flash")).toBe(modelStrengthRank("mimo-v2.6-flash"));
    expect(modelStrengthRank("qwen-3-8-max")).toBe(modelStrengthRank("qwen3.8-max"));
    expect(modelStrengthRank("openai-gpt-56-sol")).toBe(modelStrengthRank("gpt-5.6-sol"));
  });

  it("resolves -latest aliases to a ranked family, never to the unknown band", () => {
    for (const alias of [
      "claude-opus-latest", "claude-sonnet-latest", "claude-haiku-latest",
      "glm-flash-latest", "gpt-sol-latest", "gpt-terra-latest", "gpt-luna-latest",
      "gemini-pro-latest", "gemini-flash-latest", "grok-latest", "kimi-latest",
      "minimax-latest", "qwen-max-latest", "mistral-small-latest",
    ]) {
      expect(modelStrengthRank(alias)).toBeLessThan(900);
    }
    expect(modelStrengthRank("claude-opus-latest"))
      .toBeLessThan(modelStrengthRank("claude-haiku-latest"));
  });

  it("never ranks an unknown chat model below a media/utility model", () => {
    const unknownChat = modelStrengthRank("p/some-brand-new-chat");
    for (const media of [
      "gpt-image-1", "gemini-3.0-pro-image-preview", "gpt-5-search-api",
      "qwen3-vl-plus", "nano-banana", "veo3.1", "sora-2", "whisper-large",
      "cohere-embed-v-4-0", "flux-2-pro", "nemotron-3.5-content-safety",
    ]) {
      expect(modelStrengthRank(media)).toBeGreaterThan(unknownChat);
    }
  });

  it("keeps a media suffix from promoting a model into its chat family", () => {
    // Both ids name a family above, but neither is a chat endpoint.
    expect(modelStrengthRank("gemini-3.0-pro-image-preview")).toBeGreaterThanOrEqual(1000);
    expect(modelStrengthRank("gpt-5-image-mini")).toBeGreaterThanOrEqual(1000);
    expect(modelStrengthRank("grok-imagine-video")).toBeGreaterThanOrEqual(1000);
  });

  it("keeps the known routing aliases below every named family", () => {
    expect(modelStrengthRank("auto")).toBeLessThan(1000);
    expect(modelStrengthRank("auto")).toBeGreaterThan(modelStrengthRank("glm-5.3"));
    expect(modelStrengthRank("model-router")).toBe(modelStrengthRank("auto"));
  });
});

describe("sortComboModels", () => {
  it("orders alive before untested before error before dead", () => {
    const models = ["p/dead-one", "p/error-one", "p/alive-one", "p/untested-one"];
    const health = {
      "p/dead-one": { state: "dead" },
      "p/error-one": { state: "error" },
      "p/alive-one": { state: "alive", latencyMs: 900 },
    };
    expect(sortComboModels(models, health)).toEqual([
      "p/alive-one", "p/untested-one", "p/error-one", "p/dead-one",
    ]);
  });

  it("orders by family strength inside one health bucket", () => {
    const models = ["vy/glm-5.3-flash", "oc/mimo-v2.6-flash-free", "oc/deepseek-v4.1-flash-free"];
    const health = Object.fromEntries(models.map((m) => [m, { state: "alive", latencyMs: 100 }]));
    expect(sortComboModels(models, health)).toEqual([
      "oc/deepseek-v4.1-flash-free", "oc/mimo-v2.6-flash-free", "vy/glm-5.3-flash",
    ]);
  });

  it("breaks same-family ties on measured latency, measured before unmeasured", () => {
    const models = ["a/glm-5.3-flash", "b/glm-5.3-flash", "c/glm-5.3-flash"];
    const health = {
      "a/glm-5.3-flash": { state: "alive", latencyMs: 1500 },
      "b/glm-5.3-flash": { state: "alive", latencyMs: 400 },
      "c/glm-5.3-flash": { state: "alive" },
    };
    expect(sortComboModels(models, health)).toEqual([
      "b/glm-5.3-flash", "a/glm-5.3-flash", "c/glm-5.3-flash",
    ]);
  });

  it("never mutates the input list", () => {
    const models = ["b/glm-5.3", "a/deepseek-v4.1"];
    const copy = [...models];
    sortComboModels(models, {});
    expect(models).toEqual(copy);
  });

  it("maps every health state to a bucket", () => {
    expect(healthStateOrder("alive")).toBeLessThan(healthStateOrder(undefined));
    expect(healthStateOrder(undefined)).toBeLessThan(healthStateOrder("error"));
    expect(healthStateOrder("error")).toBeLessThan(healthStateOrder("dead"));
  });
});

describe("not-found classification: the message beats the status line", () => {
  it("marks a dead model when a 503 envelope carries an explicit 404 in the body", () => {
    const verdict = classifyProbe("p/gone", {
      ok: false,
      status: 503,
      error: "HTTP 503: upstream responded HTTP 404: model_not_found",
    });
    expect(verdict.state).toBe("dead");
    expect(verdict.reason).toContain("model_not_found");
  });

  it("marks a dead model when a 200-shaped error body says 404", () => {
    expect(classifyProbe("p/gone", {
      ok: false,
      status: 500,
      error: "Provider returned an error: { \"error\": { \"code\": 404, \"message\": \"Model not found\" } }",
    }).state).toBe("dead");
  });

  it("marks dead for explicit availability wording", () => {
    expect(classifyProbe("p/gone", {
      ok: false,
      status: 503,
      error: "This model is no longer available",
    }).state).toBe("dead");
    expect(classifyProbe("p/gone", {
      ok: false,
      status: 503,
      error: "The requested model is not more available on this plan",
    }).state).toBe("dead");
  });

  it("keeps transient failures as error even when they mention a gateway status", () => {
    expect(classifyProbe("p/busy", {
      ok: false,
      status: 503,
      error: "HTTP 503: overloaded, try again later",
    }).state).toBe("error");
    expect(classifyProbe("p/busy", {
      ok: false,
      status: 429,
      error: "HTTP 429: rate limited",
    }).state).toBe("error");
  });

  it("keeps credential failures as error", () => {
    expect(classifyProbe("p/key", {
      ok: false,
      status: 401,
      error: "HTTP 401: invalid api key",
    }).state).toBe("error");
    expect(classifyProbe("p/key", {
      ok: false,
      status: 403,
      error: "HTTP 403: permission denied for model x",
    }).state).toBe("error");
  });

  it("does not turn a transient 404 into a dead verdict", () => {
    expect(isNotFoundError(404, "temporarily unavailable, retry")).toBe(false);
  });

  it("still treats a bare 404 as dead", () => {
    expect(isNotFoundError(404, "")).toBe(true);
  });

  it("does not flag unrelated 400s", () => {
    expect(isNotFoundError(400, "context length exceeded")).toBe(false);
  });

  it("prefixes the status once, even when the probe already formatted it", () => {
    const verdict = classifyProbe("p/x", { ok: false, status: 404, error: "HTTP 404: nope" });
    expect(verdict.reason.startsWith("HTTP 404: HTTP 404")).toBe(false);
  });
});

describe("failure categories from a live Test all", () => {
  it("names the cause of each failure so the row is readable", () => {
    const cases = [
      [{ ok: false, status: 429, error: "429: free_rate_limited" }, "error", "rate_limit"],
      [{ ok: false, status: 503, error: "[402]: Paid Model - Credits Required" }, "error", "quota"],
      [{ ok: false, status: 503, error: "[403]: Authorization failed" }, "error", "auth"],
      [{ ok: false, status: 0, error: "Probe timed out" }, "error", "timeout"],
      [{ ok: false, status: 200, error: "ResourceExhausted: Worker local total request limit reached" }, "error", "overloaded"],
      [{ ok: false, status: 404, error: "model_not_found" }, "dead", "model_missing"],
    ];
    for (const [ping, state, category] of cases) {
      const verdict = classifyProbe("p/m", ping);
      expect({ state: verdict.state, category: verdict.category }).toEqual({ state, category });
      expect(typeof verdict.label).toBe("string");
      expect(verdict.label.length).toBeGreaterThan(0);
    }
  });

  it("does not treat the router's 'Model is unavailable' as a dead model", () => {
    // This is what an exhausted or overloaded provider returns; the model exists.
    const verdict = classifyProbe("p/m", {
      ok: false,
      status: 400,
      error: '[400]: {"error":{"type":"server_error","message":"Upstream request failed: Model is unavailable."}}',
    });
    expect(verdict.state).toBe("error");
  });

  it("reads the status quoted inside a 200 envelope instead of calling it unknown", () => {
    // Live: cl/google/gemma-4-31b-it:free answered HTTP 200 whose body says
    // "request failed with status 429". Transport succeeded; the upstream did not.
    const verdict = classifyProbe("cl/google/gemma-4-31b-it:free", {
      ok: false,
      status: 200,
      error: "Provider returned an error: Failed to create stream: failed to invoke model "
        + "'google/gemma-4-31b-it:free' with streaming: request failed with status 429: "
        + '{"error":{"message":"Provider returned error","code":429}}',
    });
    expect(verdict.state).toBe("error");
    expect(verdict.category).toBe("rate_limit");
  });

  it("does not let the envelope's own prefix decide the nested status", () => {
    // classifyProbe prepends "HTTP 200: " — that 200 must not mask the inner 429.
    const verdict = classifyProbe("cl/gemma", {
      ok: false, status: 200,
      error: "request failed with status 429",
    });
    expect(verdict.reason.startsWith("HTTP 200:")).toBe(true);
    expect(verdict.category).toBe("rate_limit");
  });

  it("names a bare provider 'Resource error' as capacity, not as a dead model", () => {
    // Live: sk2 answered 400 with {"code":"resource_error"} for two different
    // models. The provider had nothing to serve; the models are fine.
    const verdict = classifyProbe("sk2/glm-5.3-flash", {
      ok: false, status: 400,
      error: 'HTTP 400: [400]: {"error":{"message":"Resource error. Error message: '
        + '{\\"error\\":{\\"message\\":\\"Resource error \\",\\"type\\":\\"invalid_request_error\\"}},'
        + '\\"type\\":\\"invalid_request_error\\",\\"code\\":\\"resource_error\\"}}',
    });
    expect(verdict.state).toBe("error");
    expect(verdict.category).toBe("overloaded");
  });

  it("gives 'Model is unavailable' its own bucket instead of unknown_error", () => {
    const verdict = classifyProbe("ocg/longcat-2.5-preview-free", {
      ok: false, status: 400,
      error: 'HTTP 400: [400]: {"error":{"type":"server_error","message":"Upstream request failed: Model is unavailable."}}',
    });
    expect(verdict.state).toBe("error");
    expect(verdict.category).toBe("unavailable");
    expect(verdict.label).toMatch(/unavailable/i);
  });

  it("separates a rejected probe parameter from a provider fault", () => {
    // Live: nim/nvidia/nemotron-parse rejects `reasoning_effort`. The model is
    // reachable; our own request shape is what the gateway refused.
    const verdict = classifyProbe("nim/nvidia/nemotron-parse", {
      ok: false, status: 400,
      error: 'HTTP 400: [400]: {"message":"Value error, The field reasoning_effort is unsupported"}',
    });
    expect(verdict.state).toBe("error");
    expect(verdict.category).toBe("request_rejected");
  });

  it("leaves a genuinely unrecognised failure uncategorised rather than guessing", () => {
    const verdict = classifyProbe("p/m", { ok: false, status: 400, error: "something nobody has seen" });
    expect(verdict.category).toBe("unknown_error");
  });
});

describe("a broken provider deployment is not N dead models", () => {
  // Reproduces the live run: one misconfigured Worker answered all 49 of its
  // models with "Function '<uuid>': Not found for account '<id>'". Classified
  // per model that is 49 dead entries, and Remove dead would delete the combo.
  const brokenWorker = (i) => ({
    model: `nim/vendor/model-${i}`,
    state: "dead",
    category: "model_missing",
    reason: `HTTP 503: [openai-compatible-chat-aaaa/${"vendor"}/model-${i}] [404]: {"status":404,"title":"Not Found","detail":"Function '0000000${i}-1111-2222-3333-44444444444${i}': Not found for account 'ACCOUNTID123456789'"}`,
  });

  it("classifies a 'not found for account' answer as a broken provider, not a dead model", () => {
    for (let i = 0; i < 5; i += 1) {
      expect(isNotFoundError(404, brokenWorker(i).reason)).toBe(false);
    }
  });

  // The same broken deployment answers with a second wording. A live probe of one
  // combo returned both side by side, and only the first matched the broken-provider
  // rules, so one model came back dead while twenty behind the same deployment were
  // error. Remove dead would have deleted it from a working combo.
  const brokenWording = (m) =>
    `HTTP 503: [openai-compatible-chat-aaaa/${m}] [404]: {"status":404,"title":"Not Found","detail":"Function id '9fa6fd04-ba2c-4bb3-90b7-ede407a9290f' version 'null': Specified function in account 'ACCOUNTID123456789' is not found"} (reset after 26s)`;

  it("classifies the 'Specified function in account' wording as a broken provider too", () => {
    const reason = brokenWording("meta/llama-3.2-11b-vision-instruct");
    expect(isNotFoundError(503, reason)).toBe(false);
    expect(classifyFailure(503, reason).dead).toBe(false);
    expect(classifyFailure(503, reason).category).toBe("provider_broken");
  });

  it("collapses both wordings into one provider-level error for the same prefix", () => {
    // The route classifies first, so a broken deployment never reaches the
    // collapse as a dead row in the first place. What the collapse must not do is
    // turn one of them back.
    const rows = [
      { model: "nim/meta/llama-3.2-11b-vision-instruct", state: "error", category: "provider_broken", reason: brokenWording("meta/llama-3.2-11b-vision-instruct") },
      ...Array.from({ length: 4 }, (_, i) => ({ ...brokenWorker(i), state: "error", category: "provider_broken" })),
    ];
    const out = collapseProviderFailures(rows);
    expect(out.filter((r) => r.state === "dead")).toHaveLength(0);
    expect(out.every((r) => r.state === "error")).toBe(true);
  });

  it("still leaves a genuinely missing model dead", () => {
    const reason = 'HTTP 404: {"error":{"code":"model_not_found","message":"The model does not exist"}}';
    expect(isNotFoundError(404, reason)).toBe(true);
    expect(classifyFailure(404, reason).dead).toBe(true);
  });

  it("collapses the shared failure into a provider-level error", () => {
    const rows = Array.from({ length: 5 }, (_, i) => brokenWorker(i));
    const out = collapseProviderFailures(rows);
    expect(out.every((r) => r.state === "error")).toBe(true);
    expect(out.every((r) => r.providerWide === true)).toBe(true);
    expect(out.filter((r) => r.state === "dead")).toHaveLength(0);
  });

  it("treats a plain-text ingress 404 as a broken provider too", () => {
    const rows = Array.from({ length: 4 }, (_, i) => ({
      model: `nim/vendor/model-${i}`,
      state: "dead",
      category: "model_missing",
      reason: "HTTP 503: [openai-compatible-chat-x/vendor/model] [404]: 404 page not found",
    }));
    expect(collapseProviderFailures(rows).every((r) => r.state === "error")).toBe(true);
  });

  it("never collapses across providers", () => {
    const rows = ["a", "b", "c"].map((p) => ({
      model: `${p}/gone`, state: "dead", category: "model_missing", reason: "model_not_found",
    }));
    expect(collapseProviderFailures(rows).every((r) => r.state === "dead")).toBe(true);
  });

  it("keeps a genuinely missing model dead when the provider is otherwise fine", () => {
    const rows = [
      { model: "a/gone", state: "dead", category: "model_missing", reason: "model_not_found: gone" },
      { model: "a/also-gone", state: "dead", category: "model_missing", reason: "model_not_found: also-gone" },
    ];
    expect(collapseProviderFailures(rows).every((r) => r.state === "dead")).toBe(true);
  });

  it("labels a shared rate limit as account-wide instead of renaming it", () => {
    const rows = Array.from({ length: 3 }, (_, i) => ({
      model: `oc/free-${i}`, state: "error", category: "rate_limit", label: "Rate limited",
      reason: "HTTP 429: Free usage limit reached",
    }));
    const out = collapseProviderFailures(rows);
    expect(out[0].label).toContain("all models on 'oc'");
    expect(out[0].category).toBe("rate_limit");
  });

  it("leaves a lone failure untouched", () => {
    const rows = [{ model: "z/one", state: "error", category: "timeout", label: "Probe timed out" }];
    expect(collapseProviderFailures(rows)[0].providerWide).toBeUndefined();
  });
});
