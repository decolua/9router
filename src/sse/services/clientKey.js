// Match dashboardGuard's precedence for authentication, policy and billing.
export function extractClientApiKey(request) {
  const headers = request?.headers;
  if (!headers?.get) return null;
  const auth = headers.get("Authorization");
  if (auth?.startsWith("Bearer ")) return auth.slice(7);
  const key = headers.get("x-api-key") || headers.get("x-goog-api-key");
  if (key) return key;
  try { return new URL(request.url).searchParams.get("key") || null; } catch { return null; }
}
