import { describe, expect, it } from "vitest";
import { PROVIDERS } from "../../open-sse/providers/index.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { parseModel } from "../../open-sse/services/model.js";
import { resolveTransport } from "../../open-sse/services/provider.js";
import { stripUnsupportedModalities } from "../../open-sse/translator/concerns/modality.js";

const model = "qwen4-35b-a3b";

describe("Qwen4-35B-A3B on first-party endpoints", () => {
  it.each([
    ["alims-intl", "alims-intl", "dashscope-intl.aliyuncs.com"],
    ["alitp-intl", "alitp-intl", "token-plan.ap-southeast-1.maas.aliyuncs.com"],
    ["qc", "qwencloud", "token-plan.maas.qwencloudapi.com"],
  ])("preserves image input and hosted limits for %s", (alias, provider, host) => {
    const parsed = parseModel(`${alias}/${model}`);
    expect(parsed).toMatchObject({ provider, model });
    const transport = resolveTransport(parsed.provider, "openai") ?? PROVIDERS[parsed.provider];
    expect(transport.baseUrl).toBe(`https://${host}/compatible-mode/v1/chat/completions`);

    const caps = getCapabilitiesForModel(parsed.provider, parsed.model);
    const image = { type: "image_url", image_url: { url: "https://example.test/image.png" } };
    const body = { messages: [{ role: "user", content: [image] }] };
    stripUnsupportedModalities(body, "openai", caps);
    expect(body.messages[0].content).toEqual([image]);
    expect(caps).toMatchObject({
      vision: true, videoInput: true, reasoning: true, thinkingFormat: "qwen",
      contextWindow: 1000000, maxOutput: 262144,
    });
  });
});
