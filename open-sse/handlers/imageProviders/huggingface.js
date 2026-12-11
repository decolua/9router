// HuggingFace Inference Providers router — fal-ai JSON payloads, raw bytes elsewhere
//
// The router is a switchboard in front of many inference providers and is
// addressed as `<baseUrl>/<provider>/<providerModelId>`. `providerModelId` is
// the id the *provider* uses, which is not the Hub model id, so it is resolved
// through `imageConfig.modelMap` (built from the Hub API's
// inferenceProviderMapping and limited to providers the router forwards to).
//
// The router forwards the request body to the provider as-is. Every model in
// modelMap is served by fal-ai, which speaks its own JSON (`prompt`,
// `image_size`, `image_url`/`image_urls`) and answers JSON with `images[].url`
// — not the `{ inputs }` payload and raw-bytes reply of the old Inference API.
// Sending `{ inputs }` to a fal-ai path fails with 422 "body.prompt: Field
// required". The legacy shape is kept only for self-hosted endpoints (TGI).
//
// The legacy `api-inference.huggingface.co` host is gone (DNS ENOTFOUND) and is
// deliberately not referenced anywhere here.
import { nowSec, urlToBase64 } from "./_base.js";
import { PROVIDER_MEDIA } from "../../providers/index.js";

const imageConfig = () => PROVIDER_MEDIA["huggingface"]?.imageConfig || {};
const BASE_URL = imageConfig().baseUrl;
const MODEL_MAP = imageConfig().modelMap || {};

// A plain-object lookup returns inherited truthy values for keys like "toString" or
// "constructor", which would build nonsense URLs. Resolve own keys only.
const lookup = (model) => (Object.hasOwn(MODEL_MAP, model) ? MODEL_MAP[model] : undefined);

// modelMap values are either a bare path (text-to-image) or { path, task, imageField }.
const mappingPath = (entry) => (typeof entry === "string" ? entry : entry.path);
const mappingTask = (entry) => (typeof entry === "string" ? "text-to-image" : entry.task || "text-to-image");
// fal edit endpoints take the source image either as one `image_url` (FLUX.1 Kontext)
// or as an `image_urls` array (FLUX.2 edit, Qwen-Image-Edit).
const mappingImageField = (entry) => (typeof entry === "object" && entry.imageField) || "image_urls";
const isFalPath = (entry) => String(mappingPath(entry) || "").startsWith("fal-ai/");

// A connection may point at its own endpoint (self-hosted Text Generation
// Inference / TGI container). That endpoint already knows its own model ids, so
// the router mapping does not apply and the Hub id is passed through verbatim.
function customBaseUrl(creds) {
  const url = creds?.providerSpecificData?.baseUrl;
  return typeof url === "string" && url.trim() ? url.trim().replace(/\/+$/, "") : null;
}

// buildBody does not receive the connection, so buildUrl marks the request bodies
// bound for a self-hosted endpoint; those keep the legacy Inference API payload.
const customRequests = new WeakSet();

function sourceRefs(body) {
  const refs = []
    .concat(body?.image ?? [])
    .concat(Array.isArray(body?.images) ? body.images : []);
  return refs.filter((ref) => typeof ref === "string" && ref.trim()).map((ref) => ref.trim());
}

// The legacy image-to-image payload wants raw base64 — not a data URL, not a URL.
async function rawBase64(value) {
  if (/^https?:\/\//i.test(value)) return await urlToBase64(value);
  const match = /^data:image\/[^;]+;base64,(.+)$/i.exec(value);
  return match ? match[1] : value;
}

// fal accepts a URL or a data URI; a bare base64 string becomes a data URI.
function falImageRef(value) {
  if (/^https?:\/\//i.test(value) || /^data:/i.test(value)) return value;
  return `data:image/png;base64,${value}`;
}

// OpenAI-style "WxH" → fal's { width, height }; anything else is left to the provider default.
function falImageSize(size) {
  const match = /^(\d{2,5})x(\d{2,5})$/.exec(String(size || "").trim());
  return match ? { width: Number(match[1]), height: Number(match[2]) } : undefined;
}

function missingImage(model) {
  return new Error(
    `HuggingFace: model "${model}" requires a source image. ` +
      `Send it as "image" (or "images") in the request body.`
  );
}

async function falImageToBase64(image) {
  const url = typeof image === "string" ? image : image?.url;
  if (typeof url !== "string" || !url) return null;
  const match = /^data:[^;]+;base64,(.+)$/i.exec(url);
  if (match) return match[1];
  if (/^https?:\/\//i.test(url)) return await urlToBase64(url);
  return null;
}

export default {
  buildUrl: (model, creds, body) => {
    const override = customBaseUrl(creds);
    if (override) {
      // The model id is client-controlled; on a custom endpoint it lands in a URL
      // path verbatim, so reject traversal/query injection (mirrors sttCore's guard).
      if (model.includes("..") || model.includes("//") || /[?#]/.test(model)) {
        throw new Error(`HuggingFace: invalid model ID "${model}"`);
      }
      if (body && typeof body === "object") customRequests.add(body);
      return `${override}/${model}`;
    }

    const entry = lookup(model);
    if (!entry) {
      throw new Error(
        `HuggingFace: no HuggingFace router mapping for model "${model}". ` +
          `Add it to imageConfig.modelMap in open-sse/providers/registry/huggingface.js, ` +
          `or set a custom base URL on the connection.`
      );
    }
    return `${BASE_URL}/${mappingPath(entry)}`;
  },
  buildHeaders: (creds) => {
    const headers = { "Content-Type": "application/json" };
    const key = creds?.apiKey || creds?.accessToken;
    if (key) headers["Authorization"] = `Bearer ${key}`;
    return headers;
  },
  buildBody: async (model, body) => {
    const entry = lookup(model);
    const task = mappingTask(entry || "");
    const refs = sourceRefs(body);

    if (!entry || !isFalPath(entry) || customRequests.has(body)) {
      if (task === "image-to-image") {
        if (refs.length === 0) throw missingImage(model);
        // inputs carries the source image; the prompt moves under parameters.
        return { inputs: await rawBase64(refs[0]), parameters: { prompt: body.prompt } };
      }
      return { inputs: body.prompt };
    }

    // sync_mode makes fal answer with the finished image (as a data URI) instead of a queue id.
    const req = { prompt: body.prompt, sync_mode: true };
    const n = Number(body.n);
    if (Number.isInteger(n) && n > 1) req.num_images = n;
    const imageSize = falImageSize(body.size);
    if (imageSize) req.image_size = imageSize;
    if (task === "image-to-image") {
      if (refs.length === 0) throw missingImage(model);
      const field = mappingImageField(entry);
      if (field === "image_url") req.image_url = falImageRef(refs[0]);
      else req[field] = refs.map(falImageRef);
    }
    return req;
  },
  // fal paths answer JSON ({ images: [{ url }] }); self-hosted endpoints answer raw image bytes.
  async parseResponse(response) {
    const type = response.headers?.get?.("content-type") || "";
    if (type.includes("application/json")) {
      const json = await response.json();
      const images = Array.isArray(json.images) ? json.images : json.image ? [json.image] : [];
      const data = [];
      for (const image of images) {
        const b64 = await falImageToBase64(image);
        if (b64) data.push({ b64_json: b64 });
      }
      if (data.length === 0) throw new Error("HuggingFace: provider returned no image");
      return { created: nowSec(), data };
    }
    const buf = await response.arrayBuffer();
    const base64 = Buffer.from(buf).toString("base64");
    return { created: nowSec(), data: [{ b64_json: base64 }] };
  },
  normalize: (responseBody) => responseBody,
};
