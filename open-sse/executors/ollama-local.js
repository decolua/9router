import { DefaultExecutor } from "./default.js";
import { resolveOllamaLocalHost } from "../config/providers.js";

export class OllamaLocalExecutor extends DefaultExecutor {
  constructor(generate = null) {
    super("ollama-local");
    this.generate = generate;
  }

  // The registry holds a singleton. Keep native options request-local.
  forGenerate(request) {
    return new OllamaLocalExecutor(request);
  }

  transformRequest(model, body, stream, credentials) {
    if (!this.generate) return super.transformRequest(model, body, stream, credentials);
    const result = { model, stream };
    for (const key of ["prompt", "suffix", "system", "images", "format", "raw", "options",
      "keep_alive", "think", "logprobs", "top_logprobs"]) {
      if (this.generate[key] !== undefined) result[key] = this.generate[key];
    }
    return result;
  }

  buildUrl(model, stream, urlIndex = 0, credentials = null) {
    return `${resolveOllamaLocalHost(credentials)}/api/${this.generate ? "generate" : "chat"}`;
  }
}

export default OllamaLocalExecutor;
