import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadRuntimeDep } from "./lazyRuntime.js";

const WREQ_POOLS_GLOBAL_KEY = "__xrouterWreqSessionPools";

let cachedWreq = null;

function getNativeRequire() {
  if (typeof globalThis !== "undefined") {
    if (typeof globalThis.__xrouter_native_require__ === "function") return globalThis.__xrouter_native_require__;
    if (typeof globalThis.__non_webpack_require__ === "function") return globalThis.__non_webpack_require__;
  }
  if (typeof __non_webpack_require__ === "function") return __non_webpack_require__;
  try {
    if (typeof process !== "undefined" && typeof process.getBuiltinModule === "function") {
      const nodeModule = process.getBuiltinModule("module");
      if (typeof nodeModule?.createRequire === "function") {
        return nodeModule.createRequire(process.cwd() + "/package.json");
      }
    }
  } catch {}
  try {
    const dynamicRequire = new Function(
      "fromPath",
      "const m = typeof process !== 'undefined' && process.getBuiltinModule ? process.getBuiltinModule('module') : (typeof require !== 'undefined' ? require('module') : null); return m ? m.createRequire(fromPath) : null;"
    );
    const req = dynamicRequire(process.cwd() + "/package.json");
    if (req) return req;
  } catch {}
  return null;
}

export function isValidWreq(mod) {
  return Boolean(mod && (typeof mod.createSession === "function" || typeof mod.default?.createSession === "function"));
}

export function normalizeWreq(mod) {
  if (!mod) return null;
  return typeof mod.createSession === "function" ? mod : mod.default;
}

/**
 * Resolve wreq-js across standalone Next.js chunks, native CJS hooks, and lazy runtime installs.
 */
export async function getWreqModule() {
  if (typeof globalThis !== "undefined" && isValidWreq(globalThis.__xrouter_wreq__)) {
    return normalizeWreq(globalThis.__xrouter_wreq__);
  }
  if (cachedWreq) return cachedWreq;

  const nativeReq = getNativeRequire();
  if (nativeReq) {
    try {
      const mod = nativeReq("wreq-js");
      if (isValidWreq(mod)) {
        cachedWreq = normalizeWreq(mod);
        return cachedWreq;
      }
    } catch {}
  }

  let createReq = null;
  if (nativeReq && typeof nativeReq.resolve === "function") {
    try {
      const nodeModule = nativeReq("node:module") || nativeReq("module");
      createReq = nodeModule?.createRequire || nodeModule?.default?.createRequire;
    } catch {}
  }
  if (!createReq && typeof process !== "undefined" && typeof process.getBuiltinModule === "function") {
    try {
      createReq = process.getBuiltinModule("module")?.createRequire;
    } catch {}
  }
  if (!createReq) {
    try {
      const dynamicModule = new Function(
        "return (typeof process !== 'undefined' && process.getBuiltinModule ? process.getBuiltinModule('module') : (typeof require !== 'undefined' ? require('module') : null));"
      );
      createReq = dynamicModule()?.createRequire;
    } catch {}
  }

  const cwd = process.cwd();
  const pkgCandidates = [
    path.resolve(cwd, "package.json"),
    path.resolve(cwd, ".next", "standalone", "package.json"),
    path.resolve(cwd, "..", "package.json"),
    path.resolve(cwd, "..", "..", "package.json"),
    "/root/xrouter/.next/standalone/package.json",
    "/root/xrouter/package.json",
  ];
  const directCandidates = [
    path.resolve(cwd, "node_modules", "wreq-js", "dist", "wreq-js.cjs"),
    path.resolve(cwd, ".next", "standalone", "node_modules", "wreq-js", "dist", "wreq-js.cjs"),
    path.resolve(cwd, "..", "..", "node_modules", "wreq-js", "dist", "wreq-js.cjs"),
    "/root/xrouter/.next/standalone/node_modules/wreq-js/dist/wreq-js.cjs",
    "/root/xrouter/node_modules/wreq-js/dist/wreq-js.cjs",
  ];

  if (typeof createReq === "function") {
    for (const pkg of pkgCandidates) {
      if (!fs.existsSync(pkg)) continue;
      try {
        const req = createReq(pkg);
        const mod = req("wreq-js");
        if (isValidWreq(mod)) {
          cachedWreq = normalizeWreq(mod);
          return cachedWreq;
        }
      } catch {}
    }

    for (const direct of directCandidates) {
      if (!fs.existsSync(direct)) continue;
      for (const pkg of pkgCandidates) {
        if (!fs.existsSync(pkg)) continue;
        try {
          const req = createReq(pkg);
          const mod = req(direct);
          if (isValidWreq(mod)) {
            cachedWreq = normalizeWreq(mod);
            return cachedWreq;
          }
        } catch {}
      }
    }
  }

  try {
    const mod = await loadRuntimeDep("wreq-js");
    if (isValidWreq(mod)) {
      cachedWreq = normalizeWreq(mod);
      return cachedWreq;
    }
  } catch {}

  try {
    const dynamicImport = new Function("specifier", "return import(specifier)");
    const mod = await dynamicImport("wreq-js");
    if (isValidWreq(mod)) {
      cachedWreq = normalizeWreq(mod);
      return cachedWreq;
    }
    for (const file of directCandidates) {
      if (!fs.existsSync(file)) continue;
      try {
        const fileMod = await dynamicImport(pathToFileURL(file).href);
        if (isValidWreq(fileMod)) {
          cachedWreq = normalizeWreq(fileMod);
          return cachedWreq;
        }
      } catch {}
    }
  } catch {}

  try {
    const mod = await import(/* webpackIgnore: true */ "wreq-js");
    if (isValidWreq(mod)) {
      cachedWreq = normalizeWreq(mod);
      return cachedWreq;
    }
  } catch (esmError) {
    throw new Error(`wreq-js import failed: ${esmError?.message || esmError}`);
  }

  throw new Error("wreq-js runtime missing createSession");
}

function getPoolStore(namespace) {
  const root =
    globalThis[WREQ_POOLS_GLOBAL_KEY] && typeof globalThis[WREQ_POOLS_GLOBAL_KEY] === "object"
      ? globalThis[WREQ_POOLS_GLOBAL_KEY]
      : (globalThis[WREQ_POOLS_GLOBAL_KEY] = Object.create(null));
  if (!root[namespace]) {
    root[namespace] = {
      sessionCache: new Map(),
      sweepTimer: null,
    };
  }
  return root[namespace];
}

export function closeWreqSessionEntry(entry) {
  if (!entry || entry.closed) return;
  entry.closed = true;
  entry.promise?.then((s) => s?.close?.()).catch(() => {});
}

/**
 * Create a bounded, idle-TTL-aware native wreq-js session pool keyed by namespace on globalThis.
 * Ensures native BoringSSL sessions are closed via session.close() only after all active readers finish.
 */
export function createWreqSessionPool({
  namespace,
  maxSessions = 16,
  idleTtlMs = 3 * 60 * 1000,
  sweepIntervalMs = 60 * 1000,
  buildSessionOptions,
} = {}) {
  const state = getPoolStore(namespace);
  const sessionCache = state.sessionCache;

  const stopSweepIfEmpty = () => {
    if (sessionCache.size === 0 && state.sweepTimer) {
      clearInterval(state.sweepTimer);
      state.sweepTimer = null;
    }
  };

  const retire = (cacheKey, targetEntry = undefined) => {
    const current = sessionCache.get(cacheKey);
    const entry = targetEntry || current;
    if (current && (!targetEntry || current === targetEntry)) {
      sessionCache.delete(cacheKey);
    }
    if (entry) {
      entry.pendingClose = true;
      if (entry.activeCount <= 0) {
        closeWreqSessionEntry(entry);
      }
    }
    stopSweepIfEmpty();
  };

  const release = (entry) => {
    if (!entry) return;
    entry.activeCount = Math.max(0, entry.activeCount - 1);
    entry.lastUsedAt = Date.now();
    if (entry.activeCount === 0 && entry.pendingClose) {
      closeWreqSessionEntry(entry);
    }
  };

  const sweepIdle = (now = Date.now(), ttlMs = idleTtlMs) => {
    let closed = 0;
    for (const [k, entry] of sessionCache) {
      if (entry.activeCount <= 0 && now - entry.lastUsedAt >= ttlMs) {
        sessionCache.delete(k);
        entry.pendingClose = true;
        closeWreqSessionEntry(entry);
        closed++;
      }
    }
    stopSweepIfEmpty();
    return closed;
  };

  const ensureSweepTimer = () => {
    if (state.sweepTimer || sessionCache.size === 0) return;
    state.sweepTimer = setInterval(() => {
      sweepIdle();
    }, sweepIntervalMs);
    state.sweepTimer?.unref?.();
  };

  const evictOverCap = (keepKey) => {
    while (sessionCache.size > maxSessions) {
      let victimKey = null;
      for (const k of sessionCache.keys()) {
        if (k !== keepKey) {
          victimKey = k;
          break;
        }
      }
      if (victimKey === null) break;
      retire(victimKey, sessionCache.get(victimKey));
    }
  };

  const createEntry = (cacheKey, proxyUrl = "") => {
    const now = Date.now();
    let entry;
    const promise = (async () => {
      const wreq = await getWreqModule();
      if (!wreq || typeof wreq.createSession !== "function") {
        throw new Error("wreq-js runtime missing createSession");
      }
      const opts = buildSessionOptions ? buildSessionOptions(proxyUrl) : { profile: "chrome_133" };
      return await wreq.createSession(opts);
    })().catch((err) => {
      if (sessionCache.get(cacheKey) === entry) {
        sessionCache.delete(cacheKey);
      }
      stopSweepIfEmpty();
      throw err;
    });

    entry = {
      promise,
      lastUsedAt: now,
      activeCount: 1,
      pendingClose: false,
      closed: false,
    };
    sessionCache.set(cacheKey, entry);
    evictOverCap(cacheKey);
    ensureSweepTimer();
    return entry;
  };

  const acquire = async (cacheKey, proxyUrl = "", { touchExisting = true } = {}) => {
    const now = Date.now();
    const existing = sessionCache.get(cacheKey);
    if (existing) {
      if (existing.activeCount <= 0 && now - existing.lastUsedAt >= idleTtlMs) {
        retire(cacheKey, existing);
      } else {
        if (touchExisting) {
          sessionCache.delete(cacheKey);
          sessionCache.set(cacheKey, existing);
        }
        existing.lastUsedAt = now;
        existing.activeCount++;
        const session = await existing.promise;
        return { cacheKey, entry: existing, session };
      }
    }

    const entry = createEntry(cacheKey, proxyUrl);
    try {
      const session = await entry.promise;
      return { cacheKey, entry, session };
    } catch (err) {
      release(entry);
      throw err;
    }
  };

  const resetAll = () => {
    for (const [k, entry] of [...sessionCache.entries()]) {
      retire(k, entry);
    }
    stopSweepIfEmpty();
  };

  return {
    sessionCache,
    maxSessions,
    idleTtlMs,
    acquire,
    release,
    retire,
    sweepIdle,
    evictOverCap,
    ensureSweepTimer,
    createEntry,
    resetAll,
  };
}

/**
 * Pull-based stream wrapper with zero extra buffering that triggers cleanup on mid-stream errors
 * and runs onFinally exactly when downstream finishes, errors, or cancels.
 */
export function wrapStreamWithErrorCleanup(body, onStreamError, onFinally) {
  if (!body || typeof body.getReader !== "function") {
    onFinally?.();
    return body;
  }
  const reader = body.getReader();
  return new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          try { reader.releaseLock(); } catch {}
          onFinally?.();
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        try { reader.releaseLock(); } catch {}
        try { onStreamError?.(err); } catch {}
        onFinally?.();
        controller.error(err);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } catch {}
      try { reader.releaseLock(); } catch {}
      onFinally?.();
    },
  });
}
