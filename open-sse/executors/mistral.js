import { DefaultExecutor } from "./default.js";

// Mistral routes Vibe-scoped API keys to `vibe_budget` (instead of `api_budget` / 2303)
// only when `metadata.call_source` is `"vibe_code"`.
const DEFAULT_METADATA = { call_source: "vibe_code" };

export class MistralExecutor extends DefaultExecutor {
  constructor() {
    super("mistral");
  }

  transformRequest(model, body, stream, credentials) {
    const transformed = super.transformRequest(model, body, stream, credentials);
    if (!transformed || typeof transformed !== "object" || Array.isArray(transformed)) return transformed;

    const meta = transformed.metadata && typeof transformed.metadata === "object" && !Array.isArray(transformed.metadata)
      ? transformed.metadata
      : {};
    const merged = { ...meta };
    for (const [key, value] of Object.entries(DEFAULT_METADATA)) {
      if (merged[key] === undefined || merged[key] === null || merged[key] === "") merged[key] = value;
    }
    return { ...transformed, metadata: merged };
  }
}
