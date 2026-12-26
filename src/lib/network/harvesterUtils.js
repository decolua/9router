import os from "node:os";

const DEFAULT_MAX_FEED_BYTES = 320 * 1024;
const DEFAULT_MAX_HEALTHY_POOL = 40;

export function parseBoundedInt(value, fallback, min, max) {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

export function getHostCpuCount() {
  if (typeof os.availableParallelism === "function") {
    return Math.max(1, os.availableParallelism());
  }
  return Math.max(1, os.cpus()?.length || 1);
}

/**
 * Resolves adaptive concurrency, feed byte limits, and event-loop yield settings
 * based on host CPU parallelism (e.g. 0.2-1 vCPU containers) and env overrides.
 */
export function resolveHarvesterRuntimeConfig({ env = process.env, cpuCount } = {}) {
  const cpus = Math.max(1, Number(cpuCount) || getHostCpuCount());
  const isLowCpu = cpus <= 1;

  let defaults;
  if (cpus <= 1) {
    defaults = {
      tcpConcurrency: 24,
      maxActiveProbes: 8,
      autoScanBatchSize: 5,
      batchYieldMs: 20,
    };
  } else if (cpus <= 2) {
    defaults = {
      tcpConcurrency: 48,
      maxActiveProbes: 16,
      autoScanBatchSize: 8,
      batchYieldMs: 15,
    };
  } else {
    defaults = {
      tcpConcurrency: 120,
      maxActiveProbes: 60,
      autoScanBatchSize: 15,
      batchYieldMs: 10,
    };
  }

  return {
    cpuCount: cpus,
    isLowCpu,
    tcpConcurrency: parseBoundedInt(env.HARVEST_TCP_CONCURRENCY, defaults.tcpConcurrency, 1, 200),
    maxActiveProbes: parseBoundedInt(env.HARVEST_MAX_PROBES, defaults.maxActiveProbes, 1, 100),
    autoScanBatchSize: parseBoundedInt(env.AUTO_SCAN_BATCH_SIZE, defaults.autoScanBatchSize, 1, 50),
    batchYieldMs: parseBoundedInt(env.HARVEST_BATCH_YIELD_MS, defaults.batchYieldMs, 0, 1000),
    maxFeedBytes: parseBoundedInt(env.HARVEST_MAX_FEED_BYTES, DEFAULT_MAX_FEED_BYTES, 32 * 1024, 2 * 1024 * 1024),
    maxHealthyPool: parseBoundedInt(env.HARVEST_MAX_HEALTHY_POOL, DEFAULT_MAX_HEALTHY_POOL, 0, 5000),
  };
}

export function computeHarvestCandidateLimit(target = 5) {
  const numericTarget = Math.max(1, Number(target) || 5);
  return Math.min(1000, Math.max(400, numericTarget * 40));
}

export function yieldEventLoop(ms = 20) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Reads a fetch Response stream chunk-by-chunk up to maxBytes, canceling the
 * underlying reader immediately once the limit is reached to protect V8 heap.
 */
export async function readBoundedText(res, maxBytes = DEFAULT_MAX_FEED_BYTES) {
  const limit = Math.max(1024, Number(maxBytes) || DEFAULT_MAX_FEED_BYTES);
  const body = res?.body;

  if (!body || typeof body.getReader !== "function") {
    const raw = typeof res?.text === "function" ? await res.text() : "";
    const truncated = raw.length > limit;
    const text = truncated ? raw.slice(0, limit) : raw;
    return { text, truncated, bytesRead: Buffer.byteLength(text, "utf8") };
  }

  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  const parts = [];
  let bytesRead = 0;
  let truncated = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      if (bytesRead + value.byteLength >= limit) {
        const remaining = limit - bytesRead;
        if (remaining > 0) {
          parts.push(decoder.decode(value.subarray(0, remaining), { stream: true }));
          bytesRead += remaining;
        }
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }

      parts.push(decoder.decode(value, { stream: true }));
      bytesRead += value.byteLength;
    }
    parts.push(decoder.decode());
    return { text: parts.join(""), truncated, bytesRead };
  } finally {
    try {
      reader.releaseLock?.();
    } catch {}
  }
}
