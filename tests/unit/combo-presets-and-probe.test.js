import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { buildKnownPrefixes } from "@/shared/utils/deadModels.js";
import { classifyStatic, classifyProbe, isNotFoundError } from "@/shared/utils/comboProbe.js";

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let repo;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-combo-presets-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  repo = await import("@/lib/db/repos/comboPresetsRepo.js");
});

afterAll(() => {
  vi.resetModules();
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
});

describe("combo user presets repository", () => {
  it("creates, updates, duplicates and deletes presets", async () => {
    const created = await repo.createUserPreset({ name: "Coding", models: ["a/x", "b/y", "a/x"] });
    expect(created.models).toEqual(["a/x", "b/y"]);
    expect(await repo.getUserPresetById(created.id)).toEqual(created);

    const updated = await repo.updateUserPreset(created.id, { name: "Coding2", models: ["c/z"] });
    expect(updated.name).toBe("Coding2");
    expect(updated.models).toEqual(["c/z"]);

    const dup = await repo.duplicateUserPreset(created.id);
    expect(dup.id).not.toBe(created.id);
    expect(dup.name).toBe("Coding2 (Copy)");

    expect((await repo.getUserPresets()).map((p) => p.id).sort()).toEqual([created.id, dup.id].sort());
    expect(await repo.deleteUserPreset(created.id)).toBe(true);
    expect(await repo.deleteUserPreset(created.id)).toBe(false);
    expect(await repo.getUserPresetById(created.id)).toBeNull();
  });

  it("rejects an empty name", async () => {
    await expect(repo.createUserPreset({ name: "  ", models: [] })).rejects.toThrow();
  });

  it("imports with collision renaming and skips invalid rows", async () => {
    await repo.createUserPreset({ name: "Shared", models: ["a/x"] });
    const res = await repo.importUserPresets([
      { name: "Shared", models: ["b/y"] },
      { name: "Fresh", models: ["c/z"] },
      { name: "", models: ["bad"] },
      null,
    ]);
    expect(res.importedCount).toBe(2);
    expect(res.skippedCount).toBe(2);
    expect(res.presets[0].name).not.toBe("Shared");
    expect(res.presets[1].name).toBe("Fresh");
  });
});

describe("combo model classification", () => {
  const ctx = {
    knownPrefixes: buildKnownPrefixes(
      [{ id: "openrouter", alias: "openrouter", uiAlias: "or" }, { id: "kiro", alias: "kr" }, { id: "free1", alias: "f1", noAuth: true }],
      [{ id: "node-abc", prefix: "mynode" }],
    ),
    resolveProviderId: (p) => ({ or: "openrouter", kr: "kiro", f1: "free1" }[p] || p),
    activeProviders: new Set(["openrouter"]),
    nodePrefixes: new Set(["node-abc", "mynode"]),
    noAuthPrefixes: new Set(["free1", "f1"]),
    comboNames: new Set(["SAIFREN"]),
  };

  it("classifies statically", () => {
    expect(classifyStatic("or/gpt-4o", ctx).state).toBe("probe");
    expect(classifyStatic("mynode/qwen", ctx).state).toBe("probe");
    expect(classifyStatic("f1/model", ctx).state).toBe("probe");
    expect(classifyStatic("ghost/model", ctx).state).toBe("dead");
    expect(classifyStatic("kr/claude", ctx).state).toBe("dead"); // known provider, no connection
    expect(classifyStatic("SAIFREN", ctx).state).toBe("alive");
    expect(classifyStatic("bare-alias", ctx).state).toBe("probe");
    expect(classifyStatic("  ", ctx).state).toBe("dead");
  });

  it("only treats not-found answers as dead; auth/rate/overload stay error", () => {
    expect(classifyProbe("m", { ok: true, latencyMs: 5 }).state).toBe("alive");
    expect(classifyProbe("m", { ok: false, status: 404, error: "HTTP 404" }).state).toBe("dead");
    expect(classifyProbe("m", { ok: false, status: 400, error: "HTTP 400: The model `x` does not exist" }).state).toBe("dead");
    expect(classifyProbe("m", { ok: false, status: 400, error: "HTTP 400: model_not_found" }).state).toBe("dead");
    expect(classifyProbe("m", { ok: false, status: 401, error: "HTTP 401: invalid api key" }).state).toBe("error");
    expect(classifyProbe("m", { ok: false, status: 429, error: "HTTP 429: rate limited" }).state).toBe("error");
    expect(classifyProbe("m", { ok: false, status: 503, error: "HTTP 503: overloaded" }).state).toBe("error");
    expect(classifyProbe("m", { ok: false, status: 500, error: "Provider returned no choices" }).state).toBe("error");
    expect(isNotFoundError(400, "context length exceeded")).toBe(false);
  });

  it("Modal component exports and supports max size", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const modalSrc = fs.readFileSync(path.resolve(__dirname, "../../src/shared/components/Modal.js"), "utf8");
    expect(modalSrc).toContain('max: "w-[calc(100vw-24px)]');
    expect(modalSrc).toContain('bodyClassName || "p-6 max-h-[calc(85vh-100px)]');
    expect(modalSrc).toContain("e.stopPropagation()");
  });
});
