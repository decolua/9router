// Verify exportDb / importDb include the disabledModels scope (T0b).
// Manual disabled models must survive a full DB roundtrip, otherwise they are
// silently dropped and the "backup" is incomplete.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let sqliteDb;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-db-disabled-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  sqliteDb = await import("@/lib/db/index.js");
  await sqliteDb.initDb();
});

afterAll(() => {
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("exportDb / importDb — disabledModels", () => {
  it("disabledModels roundtrips through export + import", async () => {
    await sqliteDb.disableModels("openai", ["gpt-4", "gpt-4o"]);
    await sqliteDb.disableModels("anthropic", ["claude-opus"]);

    const exported = await sqliteDb.exportDb();
    expect(exported.disabledModels).toBeDefined();
    expect(exported.disabledModels.openai).toEqual(expect.arrayContaining(["gpt-4", "gpt-4o"]));
    expect(exported.disabledModels.anthropic).toEqual(["claude-opus"]);

    // Mutate live state, then import the snapshot back — should restore exactly.
    await sqliteDb.enableModels("openai", ["gpt-4"]);
    expect(await sqliteDb.getDisabledByProvider("openai")).toEqual(["gpt-4o"]);

    await sqliteDb.importDb(exported);
    expect(await sqliteDb.getDisabledByProvider("openai")).toEqual(
      expect.arrayContaining(["gpt-4", "gpt-4o"]),
    );
    expect(await sqliteDb.getDisabledByProvider("anthropic")).toEqual(["claude-opus"]);
  });

  it("importDb wipes disabledModels when payload omits them", async () => {
    await sqliteDb.disableModels("openai", ["gpt-4"]);
    const exported = await sqliteDb.exportDb();
    delete exported.disabledModels;

    await sqliteDb.importDb(exported);
    expect(await sqliteDb.getDisabledByProvider("openai")).toEqual([]);
  });

  it("exportDb never throws when disabledModels scope is empty", async () => {
    const exported = await sqliteDb.exportDb();
    expect(exported.disabledModels).toEqual({});
  });
});

describe("exportDb / importDb — modelSchedules (T7)", () => {
  it("模型定时开关规则随整库备份往返", async () => {
    const repo = await import("@/lib/db/repos/modelScheduleRepo.js");
    const created = await repo.replaceModelSchedules("openai", [
      { modelIds: ["gpt-4o"], days: [1, 2, 3, 4, 5], start: "09:00", end: "11:00", note: "高峰期避开" },
    ]);
    expect(created).toHaveLength(1);
    const ruleId = created[0].id;

    const exported = await sqliteDb.exportDb();
    expect(exported.modelSchedules).toBeDefined();
    expect(exported.modelSchedules.openai).toHaveLength(1);
    expect(exported.modelSchedules.openai[0].modelIds).toEqual(["gpt-4o"]);

    // 改坏后再导入应还原
    await repo.replaceModelSchedules("openai", []);
    expect(await repo.getModelSchedulesByProvider("openai")).toEqual([]);

    await sqliteDb.importDb(exported);
    const back = await repo.getModelSchedulesByProvider("openai");
    expect(back).toHaveLength(1);
    expect(back[0].id).toBe(ruleId);
    expect(back[0].start).toBe("09:00");
    expect(back[0].end).toBe("11:00");
    expect(back[0].enabled).toBe(true);
  });

  it("payload 省略 modelSchedules 时清空该 scope", async () => {
    const repo = await import("@/lib/db/repos/modelScheduleRepo.js");
    await repo.replaceModelSchedules("p1", [{ modelIds: ["m"], days: [], start: "00:00", end: "23:59" }]);
    const exported = await sqliteDb.exportDb();
    delete exported.modelSchedules;
    await sqliteDb.importDb(exported);
    expect(await repo.getModelSchedulesByProvider("p1")).toEqual([]);
  });
});
