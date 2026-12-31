// Antigravity image adapter - delegates to the executor for correct request
// envelope (project, model, requestType, sessionId) and auth headers.
import { nowSec, sizeToAspectRatio } from "./_base.js";
import { getExecutor } from "../../executors/index.js";
import { isImageModel } from "../../executors/antigravity.js";
import { isNanoBananaModel } from "../../providers/capabilities.js";
import { HTTP_STATUS } from "../../config/runtimeConfig.js";

const DEFAULT_IMAGE_MODEL = "gemini-3.1-flash-image";

// Antigravity accepts up to 10 reference images per request
const MAX_REFERENCE_IMAGES = 10;

// Convert image input (data URI or raw base64) to Gemini inlineData part
function resolveImageInput(input) {
  if (input && typeof input === "object") {
    input = input.image_url?.url || input.url || input.data || input.b64_json;
  }
  if (!input || typeof input !== "string") return null;
  // data:image/png;base64,... format
  const dataUriMatch = input.match(/^data:(image\/[^;]+);base64,(.+)$/);
  if (dataUriMatch) {
    return { inlineData: { mimeType: dataUriMatch[1], data: dataUriMatch[2] } };
  }
  // Raw base64 string (assume PNG)
  if (/^[A-Za-z0-9+/]/.test(input) && input.length > 100 && !input.startsWith("http")) {
    return { inlineData: { mimeType: "image/png", data: input } };
  }
  return null;
}

// Collect reference images from the accepted request field shapes
function collectImageInputs(body) {
  const candidates = [
    body.reference_images,
    body.images,
    body.reference_image,
    body.image,
  ];
  return candidates
    .flatMap(v => (Array.isArray(v) ? v : v ? [v] : []))
    .slice(0, MAX_REFERENCE_IMAGES);
}

// Never swap in another model: the caller and the usage history would both name a model
// that did not run. A 400 is request-scoped, so the account is not cooled down for it.
function resolveImageModel(model) {
  if (!model) return DEFAULT_IMAGE_MODEL;
  if (isImageModel(model) || isNanoBananaModel(model)) return model;
  const err = new Error(`'${model}' is not an Antigravity image model. Use an image model such as ${DEFAULT_IMAGE_MODEL}, or call /v1/chat/completions.`);
  err.status = HTTP_STATUS.BAD_REQUEST;
  throw err;
}

export default {
  // Delegate to executor instead of building URL/headers/body manually
  useExecutor: true,

  // Stubs - required by imageGenerationCore interface but unused with useExecutor
  buildUrl: () => "",
  buildHeaders: () => ({}),
  buildBody: () => ({}),

  async executeViaExecutor(model, body, credentials, log) {
    const executor = getExecutor("antigravity");
    if (!executor) throw new Error("Antigravity executor not found");

    let targetModel = resolveImageModel(model);

    // Aspect ratio: explicit body.aspect_ratio wins, then body.size
    let ratio = null;
    if (body.aspect_ratio && /^\d{1,2}:\d{1,2}$/.test(String(body.aspect_ratio))) {
      ratio = String(body.aspect_ratio);
    } else if (body.size && typeof body.size === "string") {
      ratio = sizeToAspectRatio(body.size);
    }
    if (ratio) {
      const suffix = ratio.replace(":", "x");
      if (!targetModel.includes(suffix)) {
        targetModel = `${targetModel}-${suffix}`;
      }
    }

    // Gemini image models have no negative prompt param — fold it into the prompt text
    const prompt = body.negative_prompt
      ? `${body.prompt}\n\nNegative prompt: ${body.negative_prompt}`
      : body.prompt;

    // Build parts: reference images first, then the text prompt
    const parts = [];
    for (const imageInput of collectImageInputs(body)) {
      const inlineData = resolveImageInput(imageInput);
      if (inlineData) parts.push(inlineData);
    }
    parts.push({ text: prompt });

    const chatBody = {
      requestType: "image_gen",
      contents: [{ role: "user", parts }],
    };

    const result = await executor.execute({
      model: targetModel,
      body: chatBody,
      stream: false,
      credentials,
      log,
    });

    if (!result.response.ok) {
      const text = await result.response.text();
      const err = new Error(text || `HTTP ${result.response.status}`);
      err.status = result.response.status;
      try {
        const json = JSON.parse(text);
        const details = json.error?.details || [];
        for (const d of details) {
          const resetTimeStr = d.metadata?.quotaResetTimeStamp;
          if (resetTimeStr) {
            const ms = new Date(resetTimeStr).getTime();
            if (ms > Date.now()) {
              err.resetsAtMs = ms;
              break;
            }
          }
        }
      } catch {}
      throw err;
    }

    return result.response.json();
  },

  normalize: (responseBody, prompt) => {
    const candidates = responseBody.candidates || responseBody.response?.candidates || [];
    const parts = candidates[0]?.content?.parts || [];
    const images = parts.filter((p) => p.inlineData?.data).map((p) => ({
      b64_json: p.inlineData.data,
    }));
    return {
      created: nowSec(),
      data: images.length > 0 ? images : [{ b64_json: "", revised_prompt: prompt }],
    };
  },
};