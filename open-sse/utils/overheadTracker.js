// Per-phase latency telemetry for the request pipeline.
//
// The dashboard needs percentiles, not a mean: a request that spends 40ms in
// "format" and 12s waiting on upstream looks identical in an average. Keep a
// bounded reservoir per phase and compute P50/P90/P99/P99.9 on read.

const MAX_SAMPLES = 500;
const phases = new Map(); // phase -> number[] (ms)

function push(phase, ms) {
  if (!Number.isFinite(ms) || ms < 0) return;
  const bucket = phases.get(phase) || [];
  bucket.push(ms);
  if (bucket.length > MAX_SAMPLES) bucket.shift();
  phases.set(phase, bucket);
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx] * 10) / 10;
}

export function trackPhase(phase, startedAt) {
  if (startedAt == null) return;
  const start = typeof startedAt === "bigint" ? Number(startedAt) / 1e6 : Number(startedAt);
  const now = typeof performance !== "undefined" ? performance.now() : Date.now();
  push(phase, now - start);
  return now;
}

export function recordPhase(phase, ms) {
  push(phase, ms);
}

/** fn() timing helper: returns { result, ms }, recording under `phase`. */
export async function measurePhase(phase, fn) {
  const start = typeof performance !== "undefined" ? performance.now() : Date.now();
  try {
    return await fn();
  } finally {
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    push(phase, now - start);
  }
}

export function getOverheadStats() {
  const out = {};
  let total = 0;
  for (const [phase, samples] of phases.entries()) {
    const sorted = [...samples].sort((a, b) => a - b);
    total += samples.length;
    out[phase] = {
      count: samples.length,
      p50: percentile(sorted, 50),
      p90: percentile(sorted, 90),
      p99: percentile(sorted, 99),
      p999: percentile(sorted, 99.9),
      max: sorted.length ? Math.round(sorted[sorted.length - 1]) : null,
    };
  }
  return { phases: out, samples: total, window: MAX_SAMPLES };
}

export function resetOverheadStats() {
  phases.clear();
  return getOverheadStats();
}

export default { trackPhase, recordPhase, measurePhase, getOverheadStats, resetOverheadStats };
