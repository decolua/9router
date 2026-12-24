// Build OpenAI usage object. Caller computes prompt/completion/total (provider math).
// Optional details added only when > 0 (matches existing claude/gemini/codex behavior).
export function buildUsage({ promptTokens, completionTokens, totalTokens, cachedTokens = 0, cacheCreationTokens = 0, reasoningTokens = 0 }) {
  const usage = { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: totalTokens };
  if (cachedTokens > 0 || cacheCreationTokens > 0) {
    usage.prompt_tokens_details = {};
    if (cachedTokens > 0) usage.prompt_tokens_details.cached_tokens = cachedTokens;
    if (cacheCreationTokens > 0) usage.prompt_tokens_details.cache_creation_tokens = cacheCreationTokens;
  }
  if (reasoningTokens > 0) {
    usage.completion_tokens_details = { reasoning_tokens: reasoningTokens };
  }
  return usage;
}

const n = (v) => (typeof v === "number" ? v : 0);

// Token-detail fields the Responses API usage object supports, per side.
const RESPONSES_INPUT_DETAIL_KEYS = ["cached_tokens", "audio_tokens"];
const RESPONSES_OUTPUT_DETAIL_KEYS = ["reasoning_tokens", "audio_tokens", "accepted_prediction_tokens", "rejected_prediction_tokens"];

// Pick only the integer token-detail fields present on a *_tokens_details object.
export function pickUsageDetails(source, keys) {
  const details = {};
  for (const key of keys) {
    const value = source?.[key];
    if (Number.isInteger(value)) details[key] = value;
  }
  return Object.keys(details).length > 0 ? details : undefined;
}

// Chat-Completions- or Responses-shaped upstream usage → Responses API usage,
// or null when no token count was reported at all. Missing counts become 0:
// the fields are required and a null crashes strict consumers. total_tokens
// is recomputed from the parts whenever parts are reported — upstreams have
// been seen emitting corrupt totals against real in/out counts; a total-only
// report is preserved as-is.
export function toResponsesUsageShape(usage) {
  if (!usage || typeof usage !== "object") return null;

  const inputTokens = [usage.input_tokens, usage.prompt_tokens].find(Number.isInteger);
  const outputTokens = [usage.output_tokens, usage.completion_tokens].find(Number.isInteger);
  const reportedTotal = Number.isInteger(usage.total_tokens) ? usage.total_tokens : undefined;
  if (inputTokens === undefined && outputTokens === undefined && reportedTotal === undefined) return null;

  const responseUsage = {
    input_tokens: inputTokens ?? 0,
    output_tokens: outputTokens ?? 0,
    total_tokens: (inputTokens !== undefined || outputTokens !== undefined)
      ? (inputTokens ?? 0) + (outputTokens ?? 0)
      : reportedTotal,
  };
  const inDetails = pickUsageDetails(usage.input_tokens_details ?? usage.prompt_tokens_details, RESPONSES_INPUT_DETAIL_KEYS);
  const outDetails = pickUsageDetails(usage.output_tokens_details ?? usage.completion_tokens_details, RESPONSES_OUTPUT_DETAIL_KEYS);
  if (inDetails) responseUsage.input_tokens_details = inDetails;
  if (outDetails) responseUsage.output_tokens_details = outDetails;

  return responseUsage;
}

// Per-provider raw token field-map + math. Returns buildUsage() args (NOT the usage object).
// Keeps each provider's exact semantics: claude/gemini fold cache+reasoning, others don't.
const USAGE_EXTRACTORS = {
  claude(raw) {
    const input = n(raw.input_tokens), output = n(raw.output_tokens);
    const cacheRead = n(raw.cache_read_input_tokens), cacheCreate = n(raw.cache_creation_input_tokens);
    const prompt = input + cacheRead + cacheCreate;
    return { promptTokens: prompt, completionTokens: output, totalTokens: prompt + output, cachedTokens: cacheRead, cacheCreationTokens: cacheCreate };
  },
  gemini(raw) {
    const cached = n(raw.cachedContentTokenCount);
    const prompt = n(raw.promptTokenCount);
    const thoughts = n(raw.thoughtsTokenCount);
    const total = n(raw.totalTokenCount);
    let candidates = n(raw.candidatesTokenCount);
    // Fallback: derive candidates from total when upstream omits it
    if (candidates === 0 && total > 0) {
      candidates = total - prompt - thoughts;
      if (candidates < 0) candidates = 0;
    }
    return { promptTokens: prompt, completionTokens: candidates + thoughts, totalTokens: total, cachedTokens: cached, reasoningTokens: thoughts };
  },
  kiro(raw) {
    const input = n(raw.inputTokens), output = n(raw.outputTokens);
    // ponytail: Amazon Q (Kiro upstream) does not expose cache fields today,
    // but pass through any cache_read/cache_creation/cached_tokens if the
    // event shape grows them later so cost tracking keeps working without
    // a second pass.
    const cached = n(raw.cache_read_input_tokens) || n(raw.cachedTokens) || n(raw.cached_tokens);
    const cacheCreation = n(raw.cache_creation_input_tokens);
    const out = { promptTokens: input, completionTokens: output, totalTokens: input + output };
    if (cached > 0) out.cachedTokens = cached;
    if (cacheCreation > 0) out.cacheCreationTokens = cacheCreation;
    return out;
  },
  ollama(raw) {
    const input = n(raw.prompt_eval_count),
      output = n(raw.eval_count),
      // prompt_eval_cached_count is a cache-read subset of prompt_eval_count
      // (Ollama reports prompt tokens cache-INCLUSIVE, matching OpenAI/Gemini).
      cached = n(raw.prompt_eval_cached_count);
    return { promptTokens: input, completionTokens: output, totalTokens: input + output, cachedTokens: cached };
  },
  commandcode(raw) {
    const input = n(raw.inputTokens), output = n(raw.outputTokens);
    const total = typeof raw.totalTokens === "number" ? raw.totalTokens : input + output;
    const cached = n(raw.inputTokenDetails?.cacheReadTokens);
    const cacheCreate = n(raw.inputTokenDetails?.cacheWriteTokens);
    return { promptTokens: input, completionTokens: output, totalTokens: total, cachedTokens: cached, cacheCreationTokens: cacheCreate };
  },
};

// Convert provider-native usage object → OpenAI usage. Returns null if no extractor/raw.
export function toOpenAIUsage(raw, kind) {
  const extract = USAGE_EXTRACTORS[kind];
  if (!extract || !raw || typeof raw !== "object") return null;
  return buildUsage(extract(raw));
}
