import { saveRequestUsage } from "@/lib/usageDb.js";

const count = n => Number.isSafeInteger(n) && n >= 0;

// Only accept counters from a provider frame. Never persist the event itself,
// which can contain audio, transcripts or tool arguments.
export function liveTokens(provider, usage) {
  if (!usage || usage.estimated || !["openai", "gemini"].includes(provider)) return null;
  const gemini = provider === "gemini";
  const input = gemini ? usage.promptTokenCount : usage.input_tokens;
  const output = gemini ? usage.responseTokenCount ?? 0 : usage.output_tokens;
  const cached = (gemini ? usage.cachedContentTokenCount : usage.input_token_details?.cached_tokens) ?? 0;
  const total = (gemini ? usage.totalTokenCount : usage.total_tokens) ?? input + output;
  if (![input, output, cached, total].every(count) || cached > input || total < input + output || !total) return null;
  return { prompt_tokens: input, completion_tokens: output, cached_tokens: cached, total_tokens: total };
}

export async function recordLiveUsage({ provider, model, apiKey, connectionId, endpoint }, usage) {
  const tokens = liveTokens(provider, usage);
  if (!tokens || !model || !connectionId) return;
  try {
    await saveRequestUsage({ provider, model, connectionId, apiKey, endpoint, tokens, status: "success" });
  } catch {
    // A usage database outage must not turn a completed audio request into a retry.
  }
}
