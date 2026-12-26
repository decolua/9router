import { NextResponse } from "next/server";
import net from "node:net";
import { createProxyPool, getProxyPools } from "@/models";
import { testProxyUrl } from "@/lib/network/proxyTest.js";
import {
  computeHarvestCandidateLimit,
  readBoundedText,
  resolveHarvesterRuntimeConfig,
  yieldEventLoop,
} from "@/lib/network/harvesterUtils.js";

export const dynamic = "force-dynamic";

// Verified and active fresh proxy feeds (sorted by speed & working ratio)
// Datacenter proxies are acceptable for XRouter egress rotation, so raw
// high-yield feeds are prioritised over residential-only sources.
const HARVEST_FEEDS = [
  // Tier 1 — very high yield, refreshed continuously (tested 2026-12-05)
  "https://raw.githubusercontent.com/ErcinDedeoglu/proxies/main/proxies/http.txt",
  "https://raw.githubusercontent.com/SevenworksDev/proxy-list/main/proxies/http.txt",
  "https://raw.githubusercontent.com/databay-labs/free-proxy-list/master/http.txt",
  "https://raw.githubusercontent.com/Anonym0usWork1221/Free-Proxies/main/proxy_files/http_proxies.txt",
  "https://raw.githubusercontent.com/komutan234/Proxy-List-Free/main/proxies/http.txt",
  "https://raw.githubusercontent.com/TheSpeedX/SOCKS-List/master/http.txt",
  "https://raw.githubusercontent.com/jetkai/proxy-list/main/online-proxies/txt/proxies-http.txt",
  "https://raw.githubusercontent.com/casals-ar/proxy-list/main/http",
  // Tier 2 — curated / medium yield
  "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt",
  "https://raw.githubusercontent.com/proxylist-to/proxy-list/main/http.txt",
  "https://raw.githubusercontent.com/clarketm/proxy-list/master/proxy-list-raw.txt",
  "https://raw.githubusercontent.com/proxmint/free-proxy-list/main/proxies/http.txt",
  "https://raw.githubusercontent.com/sunny9577/proxy-scraper/master/generated/http_proxies.txt",
  "https://raw.githubusercontent.com/roosterkid/openproxylist/main/HTTPS_RAW.txt",
  "https://raw.githubusercontent.com/Skillter/ProxyGather/master/proxies/working-proxies-http.txt",
  "https://raw.githubusercontent.com/prxchk/proxy-list/main/http.txt",
  "https://raw.githubusercontent.com/Zaeem20/FREE_PROXIES_LIST/master/http.txt",
  // Tier 3 — JSON APIs with latency/uptime metadata
  { url: "https://proxylist.geonode.com/api/proxy-list?limit=300&page=1&sort_by=lastChecked&sort_type=desc&protocols=http%2Chttps", json: true },
];

const PROBE_TIMEOUT_MS = 3500;
const TCP_PRECHECK_TIMEOUT_MS = 1000;

const PRIORITY_FEED_COUNT = 8; // Tier 1 — very high yield, refreshed continuously
const TIER_2_FEED_COUNT = 9;   // Tier 2 — curated / medium yield
const TIER_1_FEEDS = HARVEST_FEEDS.slice(0, PRIORITY_FEED_COUNT);
const TIER_2_FEEDS = HARVEST_FEEDS.slice(PRIORITY_FEED_COUNT, PRIORITY_FEED_COUNT + TIER_2_FEED_COUNT);
const TIER_3_FEEDS = HARVEST_FEEDS.slice(PRIORITY_FEED_COUNT + TIER_2_FEED_COUNT);

/**
 * Super-fast TCP handshake pre-check: filters out dead/offline IPs in <1s
 * using raw OS sockets, without paying Undici/HTTP connection setup overhead.
 */
function tcpPrecheck(hostPort, timeoutMs = TCP_PRECHECK_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const [host, portStr] = hostPort.split(":");
    const port = Number(portStr);
    if (!host || !port) return resolve(false);

    const socket = new net.Socket();
    let settled = false;

    socket.setTimeout(timeoutMs);

    socket.on("connect", () => {
      if (!settled) {
        settled = true;
        socket.destroy();
        resolve(true);
      }
    });

    socket.on("timeout", () => {
      if (!settled) {
        settled = true;
        socket.destroy();
        resolve(false);
      }
    });

    socket.on("error", () => {
      if (!settled) {
        settled = true;
        socket.destroy();
        resolve(false);
      }
    });

    try {
      socket.connect(port, host);
    } catch {
      socket.destroy();
      resolve(false);
    }
  });
}

// In-memory state for background harvester worker
if (!global._proxyHarvesterState) {
  global._proxyHarvesterState = {
    running: false,
    loopIntervalMinutes: 0,
    targetCount: 5,
    timer: null,
    lastRunAt: null,
    lastAdded: 0,
    lastTested: 0,
    lastMessage: "Idle",
    history: [],
  };
}

const state = global._proxyHarvesterState;

function shuffleInPlace(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

async function fetchFeedBatch(feeds, targetSet, maxFeedBytes, dedupeSet = null) {
  await Promise.allSettled(
    feeds.map(async (entry) => {
      const feedUrl = typeof entry === "string" ? entry : entry.url;
      const isJson = typeof entry === "object" && Boolean(entry.json);
      try {
        const res = await fetch(feedUrl, {
          headers: { "User-Agent": "Mozilla/5.0" },
          signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) return;

        const byteLimit = isJson ? Math.max(maxFeedBytes, 512 * 1024) : maxFeedBytes;
        const { text: rawText, truncated } = await readBoundedText(res, byteLimit);

        if (isJson) {
          const json = JSON.parse(rawText);
          for (const row of json?.data || []) {
            if (!row?.ip || !row?.port) continue;
            const hp = `${row.ip}:${row.port}`.trim();
            if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}:\d{2,5}$/.test(hp) && !dedupeSet?.has(hp)) {
              targetSet.add(hp);
            }
          }
          return;
        }

        // Drop partial trailing line when truncated mid-stream so incomplete ports aren't parsed
        const lastNewline = truncated ? rawText.lastIndexOf("\n") : -1;
        const boundedText = lastNewline > 0 ? rawText.slice(0, lastNewline) : rawText;
        for (const line of boundedText.split("\n")) {
          let clean = line.trim();
          if (!clean || clean.startsWith("#")) continue;
          clean = clean.replace(/^(?:https?|socks[45]):\/\//i, "").trim();
          if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}:\d{2,5}$/.test(clean) && !dedupeSet?.has(clean)) {
            targetSet.add(clean);
          }
        }
      } catch {}
    })
  );
}

async function fetchCandidates(target = 5, runtimeConfig = resolveHarvesterRuntimeConfig()) {
  const prioritySet = new Set();
  const secondarySet = new Set();
  const candidateLimit = computeHarvestCandidateLimit(target);

  // Stage Tier 1 first; only escalate to Tier 2 & 3 if candidate pool is still below target limit
  await fetchFeedBatch(TIER_1_FEEDS, prioritySet, runtimeConfig.maxFeedBytes);

  if (prioritySet.size < candidateLimit && TIER_2_FEEDS.length > 0) {
    await fetchFeedBatch(TIER_2_FEEDS, secondarySet, runtimeConfig.maxFeedBytes, prioritySet);
  }

  if (prioritySet.size + secondarySet.size < candidateLimit && TIER_3_FEEDS.length > 0) {
    await fetchFeedBatch(TIER_3_FEEDS, secondarySet, runtimeConfig.maxFeedBytes, prioritySet);
  }

  const priorityList = shuffleInPlace(Array.from(prioritySet));
  const secondaryList = shuffleInPlace(Array.from(secondarySet));
  return priorityList.concat(secondaryList).slice(0, candidateLimit);
}

function createSemaphore(max) {
  let active = 0;
  const waiters = [];
  return {
    async acquire() {
      if (active < max) {
        active += 1;
        return;
      }
      await new Promise((resolve) => waiters.push(resolve));
      active += 1;
    },
    release() {
      active = Math.max(0, active - 1);
      const next = waiters.shift();
      if (next) next();
    },
  };
}

/**
 * Sliding worker pool with periodic event-loop yield so /v1/chat/completions
 * stays responsive during background scans on low-vCPU containers.
 */
async function runWithConcurrency(items, limit, fn, shouldStop, batchYieldMs = 0) {
  let nextIndex = 0;
  let completedSinceYield = 0;
  const workerCount = Math.min(limit, items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      if (shouldStop && shouldStop()) break;
      const idx = nextIndex;
      nextIndex += 1;
      await fn(items[idx]);
      if (batchYieldMs > 0) {
        completedSinceYield += 1;
        if (completedSinceYield >= limit) {
          completedSinceYield = 0;
          await yieldEventLoop(batchYieldMs);
        }
      }
    }
  });
  await Promise.all(workers);
}

async function executeHarvestCycle(target = 5, { force = false } = {}) {
  if (state._inCycle) return;
  state._inCycle = true;
  state.lastRunAt = new Date().toISOString();
  state.lastMessage = "Checking proxy pool capacity...";

  try {
    const runtimeConfig = resolveHarvesterRuntimeConfig();
    const existingPools = await getProxyPools();
    const healthyCount = existingPools.filter(
      (p) => p?.isActive && p?.testStatus !== "dead"
    ).length;

    if (!force && runtimeConfig.maxHealthyPool > 0 && healthyCount >= runtimeConfig.maxHealthyPool) {
      state.lastAdded = 0;
      state.lastTested = 0;
      state.lastMessage = `Skipped: Pool already has ${healthyCount} active proxies (limit ${runtimeConfig.maxHealthyPool}).`;
      return;
    }

    state.lastMessage = "Fetching fresh proxy candidate feeds...";
    const existingUrls = new Set(
      existingPools.map((p) => p.proxyUrl?.toLowerCase().trim())
    );
    const existingEgressIps = new Set(
      existingPools.map((p) => p.egressIp?.toLowerCase().trim()).filter(Boolean)
    );

    const candidates = await fetchCandidates(target, runtimeConfig);
    const unadded = candidates.filter(
      (c) => !existingUrls.has(`http://${c}`) && !existingUrls.has(`https://${c}`)
    );
    state.lastMessage = `Scanning ${unadded.length} candidate proxies (found ${candidates.length} total)...`;

    let addedCount = 0;
    let reservedCount = 0;
    let scannedCount = 0;
    const probeSem = createSemaphore(runtimeConfig.maxActiveProbes);

    await runWithConcurrency(
      unadded,
      runtimeConfig.tcpConcurrency,
      async (hostPort) => {
        if (!state.running && state.loopIntervalMinutes === 0) return;
        if (reservedCount >= target) return;

        // Stage 1: Ultra-fast TCP socket ping (<=1s). Skip dead IPs immediately!
        const tcpAlive = await tcpPrecheck(hostPort);
        if (!tcpAlive) {
          scannedCount += 1;
          if (scannedCount % 25 === 0) {
            state.lastMessage = `Scanning: ${scannedCount}/${unadded.length} tested (${addedCount}/${target} live proxies imported)...`;
          }
          return;
        }

        if (reservedCount >= target || (!state.running && state.loopIntervalMinutes === 0)) {
          return;
        }

        // Stage 2: Full HTTP(S) proxy verification through Cloudflare trace (bounded by probe semaphore)
        const proxyUrl = `http://${hostPort}`;
        await probeSem.acquire();
        try {
          if (reservedCount >= target || (!state.running && state.loopIntervalMinutes === 0)) {
            return;
          }
          const result = await testProxyUrl({
            proxyUrl,
            testUrl: "https://1.1.1.1/cdn-cgi/trace",
            timeoutMs: PROBE_TIMEOUT_MS,
          });

          if (result?.ok && reservedCount < target) {
            const egressIp = result.egressIp ? String(result.egressIp).toLowerCase().trim() : null;
            if (egressIp && existingEgressIps.has(egressIp)) {
              // Egress IP collision: drop duplicate so quota buckets are distinct
              return;
            }
            if (egressIp) existingEgressIps.add(egressIp);
            reservedCount += 1;

            const regionSuffix = result.loc ? `-[${String(result.loc).trim()}]` : "";
            const name = `XRouter-Proxy-${hostPort.replace(":", "_")}${regionSuffix}`;
            try {
              await createProxyPool({
                name,
                proxyUrl,
                type: "http",
                isActive: true,
                strictProxy: false,
                noProxy: "",
                egressIp: egressIp || null,
                loc: result.loc || null,
                testStatus: "working",
                lastTestedAt: new Date().toISOString(),
              });
              addedCount += 1;
            } catch {
              reservedCount = Math.max(addedCount, reservedCount - 1);
            }
          }
        } catch {
          // Drop dead proxy silently
        } finally {
          probeSem.release();
          scannedCount += 1;
          if (scannedCount % 25 === 0 || addedCount > state.lastAdded) {
            state.lastAdded = addedCount;
            state.lastMessage = `Scanning: ${scannedCount}/${unadded.length} tested (${addedCount}/${target} live proxies imported)...`;
          }
        }
      },
      () => reservedCount >= target || (!state.running && state.loopIntervalMinutes === 0),
      runtimeConfig.batchYieldMs
    );

    state.lastAdded = addedCount;
    state.lastTested = unadded.length;
    state.lastMessage = `Finished: Added ${addedCount} live proxies (tested ${unadded.length}).`;
  } catch (err) {
    state.lastMessage = `Cycle failed: ${err.message}`;
  } finally {
    state._inCycle = false;
    // If not looping, set running to false when complete
    if (state.loopIntervalMinutes === 0) {
      state.running = false;
    }
  }
}

function scheduleNextLoop() {
  if (state.timer) {
    clearInterval(state.timer);
    state.timer = null;
  }
  if (state.running && state.loopIntervalMinutes > 0) {
    const ms = state.loopIntervalMinutes * 60 * 1000;
    state.timer = setInterval(() => {
      if (state.running) {
        executeHarvestCycle(state.targetCount);
      }
    }, ms);
  }
}

/**
 * GET /api/proxy-pools/harvest
 * Get current harvester daemon status
 */
export async function GET() {
  return NextResponse.json({
    running: state.running,
    targetCount: state.targetCount,
    loopIntervalMinutes: state.loopIntervalMinutes,
    lastRunAt: state.lastRunAt,
    lastAdded: state.lastAdded,
    lastTested: state.lastTested,
    lastMessage: state.lastMessage,
  });
}

/**
 * POST /api/proxy-pools/harvest
 * Start, configure, or stop the background harvester worker
 */
export async function POST(request) {
  try {
    let body = {};
    try {
      body = await request.json();
    } catch {
      body = {};
    }

    const { action, target = 5, loopMinutes = 0, force = false } = body;

    if (action === "stop") {
      state.running = false;
      state.loopIntervalMinutes = 0;
      if (state.timer) {
        clearInterval(state.timer);
        state.timer = null;
      }
      state.lastMessage = "Harvester stopped by user.";
      return NextResponse.json({ success: true, running: false, message: state.lastMessage });
    }

    // Configure and start
    const numericTarget = Math.max(1, Math.min(Number(target) || 5, 200));
    const numericLoop = Number(loopMinutes) >= 0 ? Number(loopMinutes) : 0;

    state.targetCount = numericTarget;
    state.loopIntervalMinutes = numericLoop;
    state.running = true;

    scheduleNextLoop();

    // Trigger cycle in background asynchronously without blocking HTTP response
    executeHarvestCycle(numericTarget, { force: force === true });

    return NextResponse.json({
      success: true,
      running: true,
      targetCount: numericTarget,
      loopIntervalMinutes: numericLoop,
      message: `Harvester started: Target ${numericTarget} proxies${numericLoop > 0 ? `, looping every ${numericLoop}m` : ""}. Running in background.`,
    });
  } catch (error) {
    console.error("Proxy harvest error:", error);
    return NextResponse.json(
      { error: error?.message || "Failed to control proxy harvester" },
      { status: 500 }
    );
  }
}
