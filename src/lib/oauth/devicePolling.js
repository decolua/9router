import { isStaleConfirmation } from "@/lib/oauth/confirmationLifecycle";

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Poll a dashboard device-code endpoint until it reaches a terminal state.
 * The browser owns the wait/cancellation lifecycle; provider modules make
 * exactly one upstream poll per invocation.
 *
 * Every invocation terminates as exactly one of:
 *   { status: "success" }    - the provider accepted the request
 *   { status: "cancelled" }  - the owner (modal close / superseding request) stopped it
 *   { status: "timed_out" }  - the device code deadline passed
 *   { status: "failed" }     - the provider rejected it or polling was unusable
 *
 * When a `requestId` is supplied, every poll is bound to it and any
 * acknowledgement carrying a different id is stale and ignored.
 */
export async function pollDeviceAuthorization({
  poll,
  intervalSeconds = 5,
  expiresInMs = 120_000,
  isCancelled = () => false,
  sleep = defaultSleep,
  now = Date.now,
  requestId = "",
}) {
  const startedAt = now();
  const deadline = startedAt + (Number.isFinite(expiresInMs) && expiresInMs > 0 ? expiresInMs : 120_000);
  let interval = Math.max(1, Number(intervalSeconds) || 5);

  while (now() < deadline) {
    if (isCancelled()) return { status: "cancelled" };
    await sleep(interval * 1000);
    if (isCancelled()) return { status: "cancelled" };
    if (now() >= deadline) break;

    let result;
    try {
      result = await poll({ requestId });
    } catch (error) {
      if (isCancelled()) return { status: "cancelled", error };
      return { status: "failed", error };
    }
    if (isCancelled()) return { status: "cancelled", data: result };
    if (result?.success) {
      if (isStaleConfirmation(requestId, result)) continue;
      return { status: "success", data: result };
    }

    if (result?.error === "slow_down") {
      interval = Math.min(interval + 5, 30);
      continue;
    }
    if (result?.error === "authorization_pending" || result?.pending) continue;

    if (isStaleConfirmation(requestId, result)) continue;
    const error = new Error(result?.errorDescription || result?.error || "Device authorization failed");
    return { status: "failed", error };
  }

  return { status: "timed_out", error: new Error("Authorization timeout") };
}
