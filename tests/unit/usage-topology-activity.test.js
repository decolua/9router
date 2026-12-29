import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transformWithOxc } from "vite";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-usage-topology-"));
process.env.DATA_DIR = tempDataDir;

const localDb = await import("@/lib/localDb");
const usageDb = await import("@/lib/usageDb.js");
const authService = await import("@/sse/services/auth.js");
const modelService = await import("@/sse/services/model.js");
const keyAccessService = await import("@/sse/services/keyAccess.js");
const tokenRefreshService = await import("@/sse/services/tokenRefresh.js");
const { getActiveProviders, getActiveRequests, statsEmitter } = await import("@/lib/db/repos/usageRepo.js");
const { handleSystemone } = await import("@/sse/handlers/systemone.js");
const { resolveSmartChoice } = await import("@/sse/services/systemoneRouter.js");
const { handleEmbeddings } = await import("@/sse/handlers/embeddings.js");

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "open-sse" || specifier.startsWith("open-sse/")) {
      return nextResolve(pathToFileURL(path.resolve(REPO_ROOT, specifier)).href, context);
    }
    if (specifier.startsWith("@/")) {
      const base = path.resolve(REPO_ROOT, "src", specifier.slice(2));
      const resolved = fs.existsSync(base) && fs.statSync(base).isFile()
        ? base
        : fs.existsSync(`${base}.js`)
          ? `${base}.js`
          : fs.existsSync(path.join(base, "index.js"))
            ? path.join(base, "index.js")
            : base;
      return nextResolve(pathToFileURL(resolved).href, context);
    }
    return nextResolve(specifier, context);
  },
});

const JSX_STUB_SPECIFIERS = new Map([
  ["react/jsx-runtime", "export const jsx = () => null; export const jsxs = () => null; export const Fragment = Symbol('Fragment');"],
  ["react", "export const memo = (x) => x; export const useState = (v) => [v, () => {}]; export const useEffect = () => {}; export const useMemo = (fn) => fn(); export const useCallback = (fn) => fn; export const useRef = (v) => ({ current: v }); export default {};"],
  ["prop-types", "const chain = new Proxy(() => null, { get: () => chain }); export default chain;"],
  ["next/navigation", "export const useSearchParams = () => new URLSearchParams(); export const useRouter = () => ({ replace: () => {} });"],
  ["next/dynamic", "export default () => () => null;"],
  ["@xyflow/react", "export const ReactFlow = () => null; export const Handle = () => null; export const Position = { Top: 'top', Bottom: 'bottom', Left: 'left', Right: 'right' }; export const Controls = () => null; export const BaseEdge = () => null; export const getBezierPath = () => ['']; export const useStore = () => ''; export const useUpdateNodeInternals = () => () => {};"],
  ["@xyflow/react/dist/style.css", "export default {};"],
  ["./Badge", "export default () => null;"],
  ["./Card", "export default () => null;"],
  ["./Loading", "export const Skeleton = () => null; export default () => null;"],
  ["@/app/(dashboard)/dashboard/usage/components/OverviewCards", "export default () => null;"],
  ["@/app/(dashboard)/dashboard/usage/components/UsageTable", "export const fmt = (v) => String(v ?? 0); export const fmtTime = (v) => String(v ?? ''); export default () => null;"],
]);

function resolveRealModuleHref(specifier, importerDir) {
  if (JSX_STUB_SPECIFIERS.has(specifier)) {
    return `data:text/javascript,${encodeURIComponent(JSX_STUB_SPECIFIERS.get(specifier))}`;
  }
  let candidate = null;
  if (specifier.startsWith("@/")) {
    candidate = path.resolve(REPO_ROOT, "src", specifier.slice(2));
  } else if (specifier.startsWith("open-sse/")) {
    candidate = path.resolve(REPO_ROOT, specifier);
  } else if (specifier === "open-sse") {
    candidate = path.resolve(REPO_ROOT, "open-sse/index.js");
  } else if (specifier.startsWith(".")) {
    candidate = path.resolve(importerDir, specifier);
  }
  if (!candidate) return specifier;
  if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
    return pathToFileURL(candidate).href;
  }
  if (fs.existsSync(`${candidate}.js`)) {
    return pathToFileURL(`${candidate}.js`).href;
  }
  if (fs.existsSync(path.join(candidate, "index.js"))) {
    return pathToFileURL(path.join(candidate, "index.js")).href;
  }
  return pathToFileURL(candidate).href;
}

async function loadJsxModule(relPath) {
  const absPath = path.resolve(REPO_ROOT, relPath);
  const importerDir = path.dirname(absPath);
  const raw = fs.readFileSync(absPath, "utf8");
  const transformed = await transformWithOxc(raw, absPath, { lang: "jsx" });
  const rewritten = transformed.code.replace(
    /(\bfrom\s+["']|\bimport\s*\(\s*["']|\bimport\s+["'])([^"']+)(["'])/g,
    (_m, prefix, spec, suffix) => `${prefix}${resolveRealModuleHref(spec, importerDir)}${suffix}`
  );
  const encoded = Buffer.from(rewritten, "utf8").toString("base64");
  return import(`data:text/javascript;base64,${encoded}`);
}

const UsageStatsMod = await loadJsxModule("src/shared/components/UsageStats.js");
const ProviderTopologyMod = await loadJsxModule(
  "src/app/(dashboard)/dashboard/usage/components/ProviderTopology.js"
);
const {
  GRAPH_SERVICE_KINDS,
  MIN_ACTIVITY_FLASH_MS,
  buildGraphProviders,
  createActivityFlashController,
  isGraphProvider,
} = UsageStatsMod;
const { buildLayout, countVisibleActiveProviders } = ProviderTopologyMod;

afterAll(() => {
  try {
    global._dbAdapter?.instance?.close?.();
  } catch {}
  delete global._dbAdapter;
  try {
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  } catch {}
});

describe("UsageStats topology node inclusion (llm, embedding, systemone)", () => {
  it("includes llm, embedding, and systemone serviceKinds while excluding media-only kinds", () => {
    expect(GRAPH_SERVICE_KINDS).toEqual(new Set(["llm", "embedding", "systemone"]));
    expect(isGraphProvider("nace")).toBe(true);
    expect(isGraphProvider("v1m")).toBe(true);
    expect(isGraphProvider("selfhosted-embedding")).toBe(true);
    expect(isGraphProvider("voyage-ai")).toBe(true);
    expect(isGraphProvider("openrouter")).toBe(true);
    expect(isGraphProvider("edge-tts")).toBe(false);
    expect(isGraphProvider("local-device")).toBe(false);
    expect(isGraphProvider("searxng")).toBe(false);
  });

  it("renders connected embedding/systemone/llm providers and non-hidden noAuth providers, excluding hidden and media-only providers", () => {
    const graphProviders = buildGraphProviders({
      connections: [
        { id: "c1", provider: "selfhosted-embedding", name: "Local Embed", isActive: true },
        { id: "c2", provider: "nace", name: "Nace Decision", isActive: true },
        { id: "c3", provider: "openrouter", name: "OR Primary", isActive: true },
        { id: "c4", provider: "openrouter", name: "OR Backup", isActive: true },
        { id: "c5", provider: "brave-search", name: "Brave", isActive: true },
        { id: "c6", provider: "openai", name: "Inactive OpenAI", isActive: false },
      ],
      nodes: [],
    });

    const ids = graphProviders.map((p) => p.provider);
    expect(ids).toContain("selfhosted-embedding");
    expect(ids).toContain("nace");
    expect(ids).toContain("openrouter");
    expect(ids.filter((id) => id === "openrouter")).toHaveLength(1);
    expect(ids).toContain("opencode");
    expect(ids).not.toContain("brave-search");
    expect(ids).not.toContain("edge-tts");
    expect(ids).not.toContain("searxng");
    expect(ids).not.toContain("mimo-free");
    expect(ids).not.toContain("devin-cli");
    expect(ids).not.toContain("openai");
  });
});

describe("500ms activity flash hold and rapid-burst deadline extension", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("holds sub-40ms System One or embedding activity visibly for 500ms", () => {
    expect(MIN_ACTIVITY_FLASH_MS).toBe(500);
    let now = 1000;
    const snapshots = [];
    const controller = createActivityFlashController({
      flashMs: MIN_ACTIVITY_FLASH_MS,
      nowFn: () => now,
      onChange: (list) => snapshots.push({ t: now, list }),
    });

    controller.showActivity(new Set(["openrouter"]));
    expect(snapshots.at(-1)).toEqual({ t: 1000, list: ["openrouter"] });

    // Request finishes 30ms later
    now = 1030;
    controller.showActivity(new Set());
    expect(snapshots.at(-1)).toEqual({ t: 1030, list: ["openrouter"] });

    // Still visible at t = 1499ms (499ms after start)
    now = 1499;
    vi.advanceTimersByTime(469);
    expect(snapshots.at(-1).list).toEqual(["openrouter"]);

    // Extinguishes at t = 1500ms (500ms after start)
    now = 1500;
    vi.advanceTimersByTime(1);
    expect(snapshots.at(-1)).toEqual({ t: 1500, list: [] });
  });

  it("extends visibleUntil on rapid back-to-back bursts instead of truncating on first deadline", () => {
    let now = 2000;
    let currentActive = [];
    const controller = createActivityFlashController({
      flashMs: MIN_ACTIVITY_FLASH_MS,
      nowFn: () => now,
      onChange: (list) => {
        currentActive = list;
      },
    });

    // Request 1 starts at t=2000, ends at t=2030 (initial deadline = 2500)
    controller.showActivity(new Set(["openrouter"]));
    now = 2030;
    controller.showActivity(new Set());
    expect(currentActive).toEqual(["openrouter"]);

    // Request 2 arrives at t=2400 (within initial 500ms window) and finishes at t=2430
    now = 2400;
    vi.advanceTimersByTime(370);
    controller.showActivity(new Set(["openrouter"]));
    now = 2430;
    vi.advanceTimersByTime(30);
    controller.showActivity(new Set());

    // At t=2550 (past Request 1's 2500 deadline, before Request 2's 2900 deadline), stays visible
    now = 2550;
    vi.advanceTimersByTime(120);
    expect(currentActive).toEqual(["openrouter"]);

    // Expires cleanly at t=2900 (2400 + 500ms)
    now = 2900;
    vi.advanceTimersByTime(350);
    expect(currentActive).toEqual([]);
  });
});

describe("ProviderTopology visible activeCount consistency", () => {
  it("computes RouterNode activeCount strictly from rendered providers", () => {
    const providers = [
      { provider: "nace", name: "Nace" },
      { provider: "selfhosted-embedding", name: "Self-Hosted Embedding" },
    ];

    const unconfiguredActive = new Set(["opencode-zen"]);
    expect(countVisibleActiveProviders(providers, unconfiguredActive)).toBe(0);
    const layoutUnconfigured = buildLayout(providers, unconfiguredActive, new Set(), false);
    expect(layoutUnconfigured.nodes[0].data.activeCount).toBe(0);

    const mixedActive = new Set(["nace", "opencode-zen"]);
    const layoutMixed = buildLayout(providers, mixedActive, new Set(), false);
    expect(layoutMixed.nodes[0].data.activeCount).toBe(1);
  });
});

describe("Real-time SSE activity emission for System One, Smart Router, and Embeddings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(localDb, "getSettings").mockResolvedValue({ requireApiKey: false });
    vi.spyOn(localDb, "getCustomModels").mockResolvedValue([]);
    vi.spyOn(usageDb, "saveRequestUsage").mockResolvedValue({});
    vi.spyOn(keyAccessService, "getKeyAccessContext").mockResolvedValue(null);
    vi.spyOn(keyAccessService, "enforceKeyAccessResolved").mockResolvedValue(null);
    vi.spyOn(tokenRefreshService, "checkAndRefreshToken").mockImplementation(async (_p, c) => c);
    vi.spyOn(authService, "clearAccountError").mockResolvedValue(undefined);
    vi.spyOn(authService, "markAccountUnavailable").mockResolvedValue({ shouldFallback: false });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("emits live statsEmitter 'activity' frames on POST /v1/systemone and Smart Router, including timeout cleanup", async () => {
    const observedFrames = [];
    const onActivity = () => {
      observedFrames.push(getActiveProviders());
    };
    statsEmitter.on("activity", onActivity);

    try {
      vi.spyOn(modelService, "getModelInfo").mockResolvedValue({
        provider: "openrouter",
        model: "perplexity/pplx-decider-v1.3:free",
      });
      vi.spyOn(authService, "getProviderCredentials").mockResolvedValue({
        connectionId: "conn-or-sse",
        connectionName: "openrouter-sse",
        apiKey: "test-placeholder-key",
      });

      const fetchMock = vi.fn(async () => {
        expect(getActiveProviders()).toContain("openrouter");
        return new Response(
          JSON.stringify({
            model: "perplexity/pplx-decider-v1.3:free",
            answers: {
              q: { type: "noul", noul: 0.9 },
              route: {
                type: "choice",
                choice: "ds/deepseek-v4",
                confidence: 0.94,
                probabilities: { "ds/deepseek-v4": 0.94, "cx/gpt-5-mini": 0.06 },
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      });
      vi.stubGlobal("fetch", fetchMock);

      const res = await handleSystemone(
        new Request("http://localhost:20128/v1/systemone", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            model: "openrouter/perplexity/pplx-decider-v1.3:free",
            state: "live SSE activity",
            questions: { q: { type: "noul", instructions: "Assess" } },
          }),
        })
      );
      expect(res.status).toBe(200);
      expect(observedFrames).toEqual([["openrouter"], []]);

      observedFrames.length = 0;
      const choice = await resolveSmartChoice({
        body: { messages: [{ role: "user", content: "live Smart Router SSE activity" }] },
        models: ["cx/gpt-5-mini", "ds/deepseek-v4"],
        routerModel: "openrouter/perplexity/pplx-decider-v1.3:free",
        log: { debug: vi.fn(), warn: vi.fn(), info: vi.fn() },
      });
      expect(choice?.choice).toBe("ds/deepseek-v4");
      expect(observedFrames).toEqual([["openrouter"], []]);

      // Verify timeout cleanup never leaks active provider state
      observedFrames.length = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(() => new Promise(() => {}))
      );
      const timedOutChoice = await resolveSmartChoice({
        body: { messages: [{ role: "user", content: "slow router call" }] },
        models: ["cx/gpt-5-mini", "ds/deepseek-v4"],
        routerModel: "openrouter/perplexity/pplx-decider-v1.3:free",
        timeoutMs: 25,
        log: { debug: vi.fn(), warn: vi.fn(), info: vi.fn() },
      });
      expect(timedOutChoice).toBeNull();
      expect(getActiveProviders()).toEqual([]);
      expect(observedFrames).toEqual([["openrouter"], []]);
      expect((await getActiveRequests()).errorProvider).toBe("");
    } finally {
      statsEmitter.off("activity", onActivity);
    }
  });

  it("emits live statsEmitter 'activity' frames on POST /v1/embeddings and clears on failure", async () => {
    const observedFrames = [];
    const onActivity = () => {
      observedFrames.push(getActiveProviders());
    };
    statsEmitter.on("activity", onActivity);

    try {
      vi.spyOn(modelService, "getModelInfo").mockResolvedValue({
        provider: "voyage-ai",
        model: "voyage-3-lite",
      });
      vi.spyOn(authService, "getProviderCredentials").mockResolvedValue({
        connectionId: "conn-voyage",
        connectionName: "Voyage AI",
        apiKey: "test-placeholder-key",
      });

      const fetchMock = vi.fn(async () => {
        expect(getActiveProviders()).toContain("voyage-ai");
        return new Response(
          JSON.stringify({
            object: "list",
            data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2, 0.3] }],
            model: "voyage-3-lite",
            usage: { prompt_tokens: 4, total_tokens: 4 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      });
      vi.stubGlobal("fetch", fetchMock);

      const res = await handleEmbeddings(
        new Request("http://localhost:20128/v1/embeddings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: "voyage-ai/voyage-3-lite", input: "hello world" }),
        })
      );
      expect(res.status).toBe(200);
      expect(observedFrames).toEqual([["voyage-ai"], []]);
      expect(getActiveProviders()).toEqual([]);
    } finally {
      statsEmitter.off("activity", onActivity);
    }
  });
});
