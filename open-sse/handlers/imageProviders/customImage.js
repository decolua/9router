// Custom Text-to-Image node adapter (custom-image-*).
// Mirrors selfhostedEmbedding: reads baseUrl from connection providerSpecificData
// and refuses to fall back to api.openai.com when missing.

function sanitizeBaseUrl(raw) {
  let base = String(raw || "").trim().replace(/\/+$/, "");
  if (base.endsWith("/images/generations")) {
    base = base.slice(0, -"/images/generations".length);
  }
  return base;
}

export default {
  buildUrl: (model, creds) => {
    const base = sanitizeBaseUrl(creds?.providerSpecificData?.baseUrl);
    if (!base) {
      throw new Error("custom-image provider requires baseUrl in providerSpecificData");
    }
    return `${base}/images/generations`;
  },

  buildHeaders: (creds) => {
    const headers = { "Content-Type": "application/json" };
    const key = creds?.apiKey || creds?.accessToken;
    if (key) headers["Authorization"] = `Bearer ${key}`;
    return headers;
  },

  buildBody: (model, body) => {
    const {
      prompt,
      n = 1,
      size = "1024x1024",
      quality,
      style,
      response_format,
      output_format,
    } = body;
    const payload = { model, prompt, n, size };
    if (quality) payload.quality = quality;
    if (style) payload.style = style;
    if (response_format) payload.response_format = response_format;
    if (output_format) payload.output_format = output_format;
    return payload;
  },

  normalize: (responseBody) => responseBody,
};
