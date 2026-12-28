// Providers send real token counts only when a response ends, so live output is
// estimated with the same chars-per-token ratio as estimateUsage().
const CHARS_PER_TOKEN = 4;
const WINDOW_MS = 3000;
const MIN_SPAN_MS = 1000;

/** Live output rate over all in-flight requests, averaged over a short sliding window. */
export function createThroughputMeter(now = Date.now) {
  const requests = new Set();
  let samples = [];
  let burstStartedAt = 0;

  const prune = (time) => {
    const cutoff = time - WINDOW_MS;
    let expired = 0;
    while (expired < samples.length && samples[expired].time <= cutoff) expired++;
    if (expired) samples = samples.slice(expired);
  };

  return {
    start() {
      const request = { startedAt: now(), hasOutput: false };
      requests.add(request);
      return {
        addOutput(chars) {
          if (!(chars > 0) || !requests.has(request)) return;
          const time = now();
          prune(time);
          if (!samples.length) burstStartedAt = time;
          samples.push({ time, chars });
          request.hasOutput = true;
        },
        finish() {
          requests.delete(request);
          if (!requests.size) samples = [];
        },
      };
    },

    /** waitingMs is non-zero only while no in-flight request has produced output yet. */
    snapshot() {
      if (!requests.size) return { active: 0, tokensPerSecond: 0, waitingMs: 0 };
      const time = now();
      prune(time);
      const inFlight = [...requests];
      const chars = samples.reduce((sum, sample) => sum + sample.chars, 0);
      const spanMs = Math.min(WINDOW_MS, Math.max(MIN_SPAN_MS, time - burstStartedAt));
      return {
        active: inFlight.length,
        tokensPerSecond: Math.round((chars / CHARS_PER_TOKEN / spanMs) * 10_000) / 10,
        waitingMs: inFlight.some((request) => request.hasOutput)
          ? 0
          : time - Math.min(...inFlight.map((request) => request.startedAt)),
      };
    },
  };
}
