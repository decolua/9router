// Explicit models support endpoints which do not implement discovery.
export async function validateCompatibleChat({ baseUrl, apiKey, model, fetcher = fetch }) {
  const base = baseUrl?.replace(/\/+$/, "");
  if (!base) return { valid: false, error: "Missing base URL" };
  const explicitModel = typeof model === "string" ? model.trim() : "";
  const method = explicitModel ? "chat" : "models";
  try {
    const res = await fetcher(`${base}/${explicitModel ? "chat/completions" : "models"}`, {
      method: explicitModel ? "POST" : "GET",
      headers: { Authorization: `Bearer ${apiKey}`, ...(explicitModel ? { "Content-Type": "application/json" } : {}) },
      ...(explicitModel ? { body: JSON.stringify({ model: explicitModel, messages: [{ role: "user", content: "Reply briefly: hello" }] }) } : {}),
      signal: AbortSignal.timeout(60000),
    });
    if (!res.ok) return { valid: false, method, error: `Upstream HTTP ${res.status}${!explicitModel && res.status === 404 ? ": /models unavailable; supply an explicit default model" : ""}` };
    const data = await res.json();
    if (explicitModel && !data?.choices?.some(c => typeof c.message?.content === "string" && c.message.content.trim()))
      return { valid: false, method, error: "Upstream returned no assistant content" };
    if (!explicitModel && !Array.isArray(data?.data)) return { valid: false, method, error: "Invalid model discovery response" };
    return { valid: true, error: null, method };
  } catch (err) {
    return { valid: false, method, error: err?.name === "TimeoutError" || err?.name === "AbortError" ? "Validation timed out" : "Upstream connection failed" };
  }
}
