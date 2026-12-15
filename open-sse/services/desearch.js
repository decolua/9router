import desearch from "../providers/registry/desearch.js";

export async function probeDesearchApiKey(apiKey, fetcher = fetch) {
  try {
    const response = await fetcher(desearch.searchConfig.validateUrl, {
      method: desearch.searchConfig.method,
      headers: { Authorization: apiKey },
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
    if (response.ok) return { valid: true, error: null };
    if (response.status === 401 || response.status === 403) {
      return { valid: false, error: "Invalid API key" };
    }
    return { valid: false, error: `Unable to verify API key (Desearch returned ${response.status})` };
  } catch {
    return { valid: false, error: "Unable to reach Desearch to verify API key" };
  }
}
