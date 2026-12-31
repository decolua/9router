import { nativeError, nativeModelRequest } from "./nativeModelRequest.js";

const endpoint = "https://generativelanguage.googleapis.com/v1beta/models/";

export function matchesGeminiModel(value, model) {
  return value === undefined || value === model || value === "models/" + model;
}

export function geminiNativeModel(request, path, action, prepare, validate) {
  return nativeModelRequest(request, "gemini", async () => {
    const model = path.at(-1).slice(0, -action.length);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(model) ||
        !(path.length === 1 || (path.length === 2 && path[0] === "gemini"))) {
      return nativeError(400, "Invalid Gemini model path");
    }
    const body = prepare(await request.json(), model);
    if (!body) return nativeError(400, "Invalid Gemini request or mismatched model");
    return {
      requested: path.length === 1 ? model : "gemini/" + model,
      model, url: endpoint + model + action, body: JSON.stringify(body),
      authorize: account => account.apiKey ? { "x-goog-api-key": account.apiKey }
        : account.accessToken && { Authorization: "Bearer " + account.accessToken },
      async accept(result, type, headers) {
        if (type !== "application/json") return null;
        const data = await result.json();
        return validate(data, body) ? Response.json(data, { headers }) : null;
      },
    };
  });
}
