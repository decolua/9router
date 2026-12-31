// Custom models belong to the provider, not to one of its connections. Avoid
// suggesting a single server's catalog when routing could use another server.
export async function discoverSelfHostedSttModels(signal) {
  const options = { cache: "no-store", signal };
  try {
    const providers = await fetch("/api/providers", options);
    if (!providers.ok) return [];
    const { connections } = await providers.json();
    const active = connections.filter((c) => c?.provider === "selfhosted-stt" && c.isActive !== false);
    if (signal.aborted || active.length !== 1 || !active[0].id) return [];

    const response = await fetch(`/api/providers/${encodeURIComponent(active[0].id)}/models`, options);
    if (!response.ok) return [];
    const { models } = await response.json();
    const ids = models
      .filter((model) => model?.kind === "stt" && typeof model.id === "string")
      .map((model) => model.id.trim())
      .filter(Boolean);
    return [...new Set(ids)];
  } catch {
    // Discovery is optional. A transcription endpoint need not expose a catalog.
    return [];
  }
}
