const VALID_PERIODS = new Set(["today", "24h", "7d", "30d", "60d", "all"]);

export function parseUsageQuery(request) {
  const params = new URL(request.url).searchParams;
  const period = params.get("period") || "7d";
  const keyId = params.get("keyId");
  if (!VALID_PERIODS.has(period)) return { error: "Invalid period" };
  if (keyId !== null && (!keyId.trim() || params.getAll("keyId").length !== 1)) {
    return { error: "Invalid keyId" };
  }
  return { period, keyId };
}
