// https://docs.grok.com/developers/model-capabilities/images/generation
import { PROVIDER_MEDIA } from "../../providers/index.js";
import createOpenAIAdapter from "./openai.js";

const base = createOpenAIAdapter("xai");
const { imagineModel, aspectRatios } = PROVIDER_MEDIA.xai.imageConfig;
const requiresApiKey = model => model === imagineModel;

function validateRequest(model, body) {
  if (model !== imagineModel) return null;
  if (body.stream || body.deferred) return "Grok Imagine supports synchronous image generation here";
  if (body.n != null && (!Number.isInteger(body.n) || body.n < 1 || body.n > 10)) return "n must be an integer from 1 to 10";
  if (body.aspect_ratio != null && !aspectRatios.includes(body.aspect_ratio)) return "Unsupported Grok aspect_ratio";
  if (body.resolution != null && !["1k", "2k"].includes(body.resolution)) return "resolution must be 1k or 2k";
  if (body.quality != null && !["low", "medium", "auto"].includes(body.quality)) return "quality must be low, medium or auto";
  if (body.response_format != null && !["url", "b64_json"].includes(body.response_format)) return "response_format must be url or b64_json";
  return null;
}

const xai = {
  ...base,
  requiresApiKey,
  validateRequest,
  buildHeaders(credentials, requestBody, model) {
    if (requiresApiKey(model) && !credentials?.apiKey) throw new Error("Grok Imagine requires an xAI API key");
    return base.buildHeaders(credentials);
  },
  buildBody(model, body) {
    if (model !== imagineModel) return base.buildBody(model, body);
    const error = validateRequest(model, body);
    if (error) throw new Error(error);
    const request = { model, prompt: body.prompt, n: body.n ?? 1 };
    for (const field of ["resolution", "quality", "aspect_ratio", "response_format"]) {
      if (body[field] != null) request[field] = body[field];
    }
    return request;
  },
};

export default xai;
