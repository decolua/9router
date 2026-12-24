import { describe, expect, it } from "vitest";

import { PROVIDERS } from "../../open-sse/providers/index.js";
import { DefaultExecutor } from "../../open-sse/executors/default.js";
import { getExecutor } from "../../open-sse/executors/index.js";
import { resolveTransport } from "../../open-sse/services/provider.js";
import { applyThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";

// The Responses and Messages endpoints each provider documents, the Messages auth header,
// and a reasoning model from its catalogue.
const CASES = {
  openai: { model: "gpt-5.5", responses: "https://api.openai.com/v1/responses" },
  openrouter: { model: "anthropic/claude-opus-4.7", responses: "https://openrouter.ai/api/v1/responses", messages: "https://openrouter.ai/api/v1/messages", auth: "bearer", thinking: "claude-adaptive" },
  tokenharbor: { model: "claude-opus-5.5", responses: "https://tokenharbor.ai/v1/responses", messages: "https://tokenharbor.ai/v1/messages", auth: "x-api-key", thinking: "claude-adaptive" },
  "api-airforce": { model: "gpt-oss-120b", responses: "https://api.airforce/v1/responses", messages: "https://api.airforce/v1/messages", auth: "bearer" },
  bazaarlink: { model: "glm-5.1", responses: "https://api.bazaarlink.ai/v1/responses", messages: "https://api.bazaarlink.ai/v1/messages", auth: "bearer", thinking: null },
  "vercel-ai-gateway": { model: "openai/gpt-5.5", responses: "https://ai-gateway.vercel.sh/v1/responses" },
  dahl: { model: "deepseek-ai/DeepSeek-V4-Flash-0731", responses: "https://inference.dahl.global/v1/responses" },
  fireworks: { model: "accounts/fireworks/models/kimi-k3p1-pro", responses: "https://api.fireworks.ai/inference/v1/responses", messages: "https://api.fireworks.ai/inference/v1/messages", auth: "bearer" },
  venice: { model: "deepseek-v4-pro", responses: "https://api.venice.ai/api/v1/responses" },
  sambanova: { model: "GLM-5.3", messages: "https://api.sambanova.ai/v1/messages", auth: "bearer" },
  synthetic: { model: "hf:zai-org/GLM-5.3", messages: "https://api.synthetic.new/anthropic/v1/messages", auth: "bearer" },
  alicode: { model: "kimi-k2.5", messages: "https://coding.dashscope.aliyuncs.com/apps/anthropic/v1/messages", auth: "bearer" },
  "alicode-intl": { model: "glm-5", messages: "https://coding-intl.dashscope.aliyuncs.com/apps/anthropic/v1/messages", auth: "bearer" },
  baidu: { model: "deepseek-v4-pro", messages: "https://qianfan.baidubce.com/anthropic/v1/messages", auth: "bearer" },
  "glm-cn": { model: "glm-5.4", responses: "https://open.bigmodel.cn/api/v1/responses", messages: "https://open.bigmodel.cn/api/anthropic/v1/messages", auth: "bearer" },
  "volcengine-ark": { model: "glm-5.4", responses: "https://ark.cn-beijing.volces.com/api/coding/v3/responses", messages: "https://ark.cn-beijing.volces.com/api/coding/v1/messages", auth: "bearer" },
  byteplus: { model: "kimi-k2-thinking-251104", responses: "https://ark.ap-southeast.bytepluses.com/api/coding/v3/responses", messages: "https://ark.ap-southeast.bytepluses.com/api/coding/v1/messages", auth: "bearer" },
  sensenova: { model: "deepseek-v4-flash", messages: "https://token.sensenova.cn/v1/messages", auth: "bearer" },
  "sensenova-intl": { model: "sensenova-6.8-flash", messages: "https://token.sensenova.ai/v1/messages", auth: "bearer" },
};

const request = (id, format) => {
  const credentials = { apiKey: "sk-test", runtimeTransport: resolveTransport(id, format) };
  const executor = new DefaultExecutor(id);
  return { url: executor.buildUrl(CASES[id].model, true, 0, credentials), headers: executor.buildHeaders(credentials, true) };
};

describe.each(Object.entries(CASES))("%s endpoints", (id, c) => {
  const chatUrl = PROVIDERS[id].baseUrl;

  it("keeps Chat as the default transport, served by the DefaultExecutor", () => {
    expect(getExecutor(id)).toBeInstanceOf(DefaultExecutor);
    expect(resolveTransport(id, "openai")).toBeNull();
    expect(request(id, "openai").url).toBe(chatUrl);
    expect(resolveTransport(id, "gemini")).toBeNull();
  });

  it(c.responses ? "sends Responses clients to /responses with bearer auth" : "translates Responses clients to Chat", () => {
    const { url, headers } = request(id, "openai-responses");
    expect(url).toBe(c.responses || chatUrl);
    expect(headers.Authorization).toBe("Bearer sk-test");
    expect(headers["anthropic-version"]).toBeUndefined();
  });

  it(c.messages ? "sends Claude clients to /messages" : "translates Claude clients to Chat", () => {
    const { url, headers } = request(id, "claude");
    expect(url).toBe(c.messages || chatUrl);
    if (!c.messages) return;
    expect(headers["anthropic-version"]).toBeTruthy();
    if (c.auth === "bearer") {
      expect(headers.Authorization).toBe("Bearer sk-test");
      expect(headers["x-api-key"]).toBeUndefined();
    } else {
      expect(headers["x-api-key"]).toBe("sk-test");
      expect(headers.Authorization).toBeUndefined();
    }
  });

  it("keeps the provider's own headers on every endpoint", () => {
    const own = Object.keys(PROVIDERS[id].headers || {}).filter((h) => !/^(content-type|accept)$/i.test(h));
    for (const format of ["openai-responses", "claude"]) {
      const { headers } = request(id, format);
      for (const h of own) expect(headers[h]).toBe(PROVIDERS[id].headers[h]);
    }
  });

  if (c.responses) {
    it("nests reasoning effort for /responses", () => {
      const body = applyThinking("openai-responses", c.model, { input: "hi", reasoning: { effort: "high" } }, id);
      expect(body.reasoning_effort).toBeUndefined();
      expect(body.reasoning).toMatchObject({ effort: "high" });
    });
  }

  if (c.messages) {
    const expected = c.thinking === undefined ? "claude-budget" : c.thinking;
    it(`sends ${expected || "the model's own"} thinking shape to /messages`, () => {
      expect(resolveTransport(id, "claude").thinkingFormat).toBe(expected || undefined);
      const body = applyThinking("claude", c.model, { messages: [], thinking: { type: "enabled", budget_tokens: 4096 } }, id);
      expect(body.reasoning_effort).toBeUndefined();
      if (expected === "claude-budget") expect(body.thinking).toMatchObject({ type: "enabled", budget_tokens: 4096 });
      if (expected === "claude-adaptive") expect(body.output_config?.effort).toBeTruthy();
    });
  }
});
