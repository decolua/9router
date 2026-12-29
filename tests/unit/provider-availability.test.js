import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  filterEnabledNoAuthProviderIds,
  isProviderDisabled,
  normalizeDisabledProviders,
  toggleDisabledProvider,
} from "@/shared/utils/providerAvailability.js";

describe("providerAvailability pure deep module", () => {
  it("normalizes, resolves aliases, deduplicates, and sorts disabledProviders", () => {
    expect(normalizeDisabledProviders(null)).toEqual([]);
    expect(normalizeDisabledProviders(undefined)).toEqual([]);
    expect(normalizeDisabledProviders(["oc", " opencode ", "searxng", "edge-tts"])).toEqual([
      "edge-tts",
      "opencode",
      "searxng",
    ]);
    // OpenCode Free (oc -> opencode) never collides with OpenCode Zen (ocz -> opencode-zen) or OpenCode Go (ocg -> opencode-go)
    expect(normalizeDisabledProviders(["oc"])).toEqual(["opencode"]);
    expect(normalizeDisabledProviders(["ocz"])).toEqual(["opencode-zen"]);
    expect(normalizeDisabledProviders(["ocg"])).toEqual(["opencode-go"]);
  });

  it("checks canonical disabledProviders and legacy disabledModels['*'] without false positives", () => {
    expect(isProviderDisabled("opencode", { disabledProviders: ["opencode"] })).toBe(true);
    expect(isProviderDisabled("oc", { disabledProviders: ["opencode"] })).toBe(true);
    expect(isProviderDisabled("opencode", { disabledProviders: ["oc"] })).toBe(true);
    expect(isProviderDisabled("opencode-zen", { disabledProviders: ["opencode"] })).toBe(false);
    expect(isProviderDisabled("ocz", { disabledProviders: ["opencode"] })).toBe(false);

    // Legacy wildcard compatibility (#6201)
    expect(isProviderDisabled("opencode", { disabledProviders: [], disabledModels: { opencode: ["*"] } })).toBe(true);
    expect(isProviderDisabled("opencode", { disabledProviders: [], disabledModels: { oc: ["*"] } })).toBe(true);
    expect(isProviderDisabled("oc", { disabledProviders: [], disabledModels: { opencode: ["*"] } })).toBe(true);

    // Per-model disables must NOT disable the whole provider
    expect(
      isProviderDisabled("opencode", {
        disabledProviders: [],
        disabledModels: { oc: ["big-pickle"], opencode: ["jev-1.13-free"] },
      })
    ).toBe(false);
  });

  it("toggles provider enabled/disabled immutably using canonical IDs", () => {
    const initial = ["searxng"];
    const withOpencodeDisabled = toggleDisabledProvider(initial, "oc", false);
    expect(withOpencodeDisabled).toEqual(["opencode", "searxng"]);
    expect(initial).toEqual(["searxng"]);

    const reEnabled = toggleDisabledProvider(["oc", "searxng"], "opencode", true);
    expect(reEnabled).toEqual(["searxng"]);
  });

  it("filters noAuth provider IDs through both disabledProviders and legacy wildcard", () => {
    const ids = ["opencode", "google-tts", "edge-tts", "searxng"];
    expect(
      filterEnabledNoAuthProviderIds(ids, {
        disabledProviders: ["opencode"],
        disabledModels: { "edge-tts": ["*"] },
      })
    ).toEqual(["google-tts", "searxng"]);
  });
});

describe("settings.disabledProviders persistence and GET /api/providers snapshot", () => {
  const originalDataDir = process.env.DATA_DIR;
  let tempDir;
  let dbIndex;
  let disabledModelsDb;
  let settingsRoute;
  let providersRoute;

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-provider-avail-"));
    process.env.DATA_DIR = tempDir;
    try {
      global._dbAdapter?.instance?.close?.();
    } catch {}
    delete global._dbAdapter;

    dbIndex = await import("@/lib/db/index.js");
    await dbIndex.initDb();
    disabledModelsDb = await import("@/lib/disabledModelsDb.js");
    settingsRoute = await import("@/app/api/settings/route.js");
    providersRoute = await import("@/app/api/providers/route.js");
  });

  afterAll(() => {
    try {
      global._dbAdapter?.instance?.close?.();
    } catch {}
    delete global._dbAdapter;
    if (tempDir) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {}
    }
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
  });

  it("defaults disabledProviders to [] and persists canonical IDs via PATCH /api/settings without touching disabledModels", async () => {
    const initialSettings = await dbIndex.getSettings();
    expect(initialSettings.disabledProviders).toEqual([]);

    await disabledModelsDb.disableModels("oc", ["big-pickle"]);

    const disableRes = await settingsRoute.PATCH(
      new Request("http://localhost:20128/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ disabledProviders: ["oc", "searxng"] }),
      })
    );
    expect(disableRes.status).toBe(200);
    const disableJson = await disableRes.json();
    expect(disableJson.disabledProviders).toEqual(["opencode", "searxng"]);

    // Both GET /api/providers branches include additive disabledProviders
    const defaultGet = await providersRoute.GET(new Request("http://localhost:20128/api/providers"));
    expect(defaultGet.status).toBe(200);
    expect(await defaultGet.json()).toMatchObject({
      connections: expect.any(Array),
      disabledProviders: ["opencode", "searxng"],
    });

    const includeModelsGet = await providersRoute.GET(
      new Request("http://localhost:20128/api/providers?include=models")
    );
    expect(includeModelsGet.status).toBe(200);
    expect(await includeModelsGet.json()).toMatchObject({
      connections: expect.any(Array),
      liveModels: expect.any(Object),
      disabledProviders: ["opencode", "searxng"],
    });

    // Re-enabling clears disabledProviders while keeping per-model disabledModels untouched
    const enableRes = await settingsRoute.PATCH(
      new Request("http://localhost:20128/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ disabledProviders: [] }),
      })
    );
    expect(enableRes.status).toBe(200);
    expect((await enableRes.json()).disabledProviders).toEqual([]);
    expect(await disabledModelsDb.getDisabledModels()).toEqual({ oc: ["big-pickle"] });
  });

  it("rejects malformed disabledProviders payloads on PATCH /api/settings with HTTP 400", async () => {
    for (const bad of ["opencode", [123], [""], ["   "]]) {
      const res = await settingsRoute.PATCH(
        new Request("http://localhost:20128/api/settings", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ disabledProviders: bad }),
        })
      );
      expect(res.status).toBe(400);
    }
  });
});
