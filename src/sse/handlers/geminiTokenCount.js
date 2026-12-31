import { geminiNativeModel, matchesGeminiModel } from "../services/geminiNativeModel.js";

function prepare(body, model) {
  const nested = body?.generateContentRequest ?? body?.generate_content_request;
  if (!matchesGeminiModel(body?.model, model) || (nested && body.contents != null)) return null;
  const contents = nested ? nested.contents : body?.contents;
  if (!Array.isArray(contents) || !contents.length || !contents.every(item => Array.isArray(item?.parts) && item.parts.length)) {
    return null;
  }
  if (!nested) return { contents };
  if (!matchesGeminiModel(nested.model, model)) return null;
  return { generateContentRequest: { ...nested, model: "models/" + model } };
}

export function countGeminiTokens(request, path) {
  return geminiNativeModel(request, path, ":countTokens", prepare,
    data => Number.isSafeInteger(data?.totalTokens) && data.totalTokens >= 0);
}
