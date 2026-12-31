import { geminiNativeModel, matchesGeminiModel } from "../services/geminiNativeModel.js";

function normalize(item, model) {
  if (!matchesGeminiModel(item?.model, model) || !Array.isArray(item?.content?.parts) || !item.content.parts.length) {
    return null;
  }
  return { ...item, model: "models/" + model };
}

function batch(body, model) {
  if (!matchesGeminiModel(body?.model, model) || !Array.isArray(body?.requests) || !body.requests.length) return null;
  const requests = body.requests.map(item => normalize(item, model));
  return requests.every(Boolean) ? { requests } : null;
}

function isVector(item) {
  return Array.isArray(item?.values) && item.values.length > 0 && item.values.every(Number.isFinite);
}

export function embedGeminiContent(request, path) {
  if (path.at(-1).endsWith(":batchEmbedContents")) {
    return geminiNativeModel(request, path, ":batchEmbedContents", batch, (data, body) =>
      Array.isArray(data?.embeddings) && data.embeddings.length === body.requests.length && data.embeddings.every(isVector));
  }
  return geminiNativeModel(request, path, ":embedContent", normalize, data => isVector(data?.embedding));
}
