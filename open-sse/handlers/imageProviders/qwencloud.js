// QwenCloud / DashScope Multimodal Image Generation adapter
// Supports: qwen-image-3.0, z-image-turbo, wan2.7-image-pro
// Endpoint: POST {host}/api/v1/services/aigc/multimodal-generation/generation
import { nowSec } from "./_base.js";
import { resolveQwencloudBaseHost } from "../../providers/qwencloudHost.js";

function normalizeSize(size, model) {
  if (typeof size === "string" && size.trim()) {
    const trimmed = size.trim();
    if (trimmed.toLowerCase() === "auto") {
      return model === "z-image-turbo" ? "1024*1024" : undefined;
    }
    // DashScope uses "*" separator (e.g. "1024*1024"), while wan2.7-image-pro also accepts "1K" / "2K" / "4K"
    return /^\d+x\d+$/i.test(trimmed) ? trimmed.replace(/x/i, "*") : trimmed;
  }
  if (model === "z-image-turbo") return "1024*1024";
  return undefined;
}

export default {
  buildUrl: (_model, credentials) =>
    `${resolveQwencloudBaseHost(credentials)}/api/v1/services/aigc/multimodal-generation/generation`,

  buildHeaders: (creds) => {
    const headers = { "Content-Type": "application/json" };
    const key = creds?.apiKey || creds?.accessToken;
    if (key) headers["Authorization"] = `Bearer ${key}`;
    return headers;
  },

  buildBody: (model, body) => {
    const content = [{ text: body.prompt }];

    // Optional reference image(s) for editing / multi-image consistency (e.g. wan2.7-image-pro)
    const imageRefs = []
      .concat(body.image ?? body.image_url ?? [])
      .concat(Array.isArray(body.images) ? body.images : [])
      .concat(Array.isArray(body.image_urls) ? body.image_urls : [])
      .filter((ref) => typeof ref === "string" && ref.trim());
    for (const ref of imageRefs) {
      content.push({ image: ref.trim() });
    }

    const parameters = {};
    const size = normalizeSize(body.size, model);
    if (size) parameters.size = size;

    if (body.n !== undefined && body.n !== null) {
      parameters.n = Number(body.n);
    }

    if (body.prompt_extend !== undefined) {
      parameters.prompt_extend = Boolean(body.prompt_extend);
    } else if (model === "z-image-turbo") {
      parameters.prompt_extend = false;
    }

    if (body.watermark !== undefined) parameters.watermark = Boolean(body.watermark);
    if (body.negative_prompt) parameters.negative_prompt = body.negative_prompt;
    if (body.enable_sequential !== undefined) parameters.enable_sequential = Boolean(body.enable_sequential);
    if (body.seed !== undefined && body.seed !== null) parameters.seed = Number(body.seed);

    return {
      model,
      input: {
        messages: [{ role: "user", content }],
      },
      ...(Object.keys(parameters).length ? { parameters } : {}),
    };
  },

  normalize: (responseBody, prompt) => {
    const data = [];
    let revisedPrompt = prompt;

    // 1. DashScope multimodal-generation response: output.choices[].message.content[]
    const choices = responseBody?.output?.choices;
    if (Array.isArray(choices)) {
      for (const choice of choices) {
        const parts = choice?.message?.content;
        if (!Array.isArray(parts)) continue;
        for (const part of parts) {
          if (part?.text && typeof part.text === "string") {
            revisedPrompt = part.text;
          }
          if (part?.image && typeof part.image === "string") {
            data.push({ url: part.image, revised_prompt: revisedPrompt });
          }
        }
      }
    }

    // 2. Fallback: DashScope image-synthesis response: output.results[].url
    const results = responseBody?.output?.results;
    if (!data.length && Array.isArray(results)) {
      for (const item of results) {
        if (item?.url) {
          data.push({ url: item.url, revised_prompt: item.actual_prompt || prompt });
        }
      }
    }

    return {
      created: nowSec(),
      data,
    };
  },
};
