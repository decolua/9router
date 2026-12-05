// 模型定时开关：窗口判定（纯函数）+ 并集合并 + repo CRUD。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let db;
let sched;

// 用固定本地时间构造 Date（0=周日..6=周六）
function at(dayOfWeek, hh, mm) {
  // 2026-01-04 是周日(0)，逐日 +1 得到目标星期
  const base = new Date(2026, 0, 4 + dayOfWeek, hh, mm, 0, 0);
  return base;
}

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-schedule-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  sched = await import("@/lib/modelSchedule.js");
  db = await import("@/lib/db/index.js");
  await db.initDb();
  const { createModelSchedule } = await import("@/lib/db/repos/modelScheduleRepo.js");
  globalThis.__createModelSchedule = createModelSchedule;
  globalThis.__msRepo = await import("@/lib/db/repos/modelScheduleRepo.js");
});

afterAll(() => {
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("toMinutes (纯函数)", () => {
  it("解析合法 HH:MM", () => {
    expect(sched.toMinutes("00:00")).toBe(0);
    expect(sched.toMinutes("09:30")).toBe(570);
    expect(sched.toMinutes("23:59")).toBe(1439);
  });
  it("非法格式返回 null", () => {
    expect(sched.toMinutes("24:00")).toBeNull();
    expect(sched.toMinutes("9:5")).toBeNull();
    expect(sched.toMinutes(null)).toBeNull();
    expect(sched.toMinutes("")).toBeNull();
  });
});

describe("isRuleActive (窗口判定)", () => {
  it("当天窗口内/外", () => {
    const rule = { days: [], start: "09:00", end: "11:00", enabled: true };
    expect(sched.isRuleActive(rule, at(1, 9, 0))).toBe(true); // 边界起
    expect(sched.isRuleActive(rule, at(1, 10, 59))).toBe(true);
    expect(sched.isRuleActive(rule, at(1, 11, 0))).toBe(false); // 边界止（不含）
    expect(sched.isRuleActive(rule, at(1, 8, 59))).toBe(false);
  });

  it("跨午夜窗口（start > end）", () => {
    const rule = { days: [], start: "22:00", end: "02:00", enabled: true };
    expect(sched.isRuleActive(rule, at(1, 22, 0))).toBe(true);
    expect(sched.isRuleActive(rule, at(1, 23, 30))).toBe(true);
    expect(sched.isRuleActive(rule, at(1, 0, 30))).toBe(true);
    expect(sched.isRuleActive(rule, at(1, 1, 59))).toBe(true);
    expect(sched.isRuleActive(rule, at(1, 2, 0))).toBe(false);
    expect(sched.isRuleActive(rule, at(1, 12, 0))).toBe(false);
  });

  it("enabled=false 永不生效", () => {
    const rule = { days: [], start: "00:00", end: "23:59", enabled: false };
    expect(sched.isRuleActive(rule, at(1, 12, 0))).toBe(false);
  });

  it("days 过滤：仅在指定星期生效", () => {
    const rule = { days: [1, 2, 3, 4, 5], start: "09:00", end: "11:00", enabled: true }; // 周一~周五
    expect(sched.isRuleActive(rule, at(1, 10, 0))).toBe(true); // 周一
    expect(sched.isRuleActive(rule, at(5, 10, 0))).toBe(true); // 周五
    expect(sched.isRuleActive(rule, at(6, 10, 0))).toBe(false); // 周六
    expect(sched.isRuleActive(rule, at(0, 10, 0))).toBe(false); // 周日
  });

  it("days 为空或 7 天 = 每天生效", () => {
    expect(sched.isRuleActive({ days: [], start: "00:00", end: "23:59" }, at(3, 12, 0))).toBe(true);
    expect(
      sched.isRuleActive({ days: [0, 1, 2, 3, 4, 5, 6], start: "00:00", end: "23:59" }, at(6, 12, 0)),
    ).toBe(true);
  });

  it("非法 start/end 永不生效（fail-safe）", () => {
    expect(sched.isRuleActive({ days: [], start: "bad", end: "11:00" }, at(1, 10, 0))).toBe(false);
    expect(sched.isRuleActive({ days: [], start: "09:00", end: null }, at(1, 10, 0))).toBe(false);
  });
});

describe("生效集合 = 手动禁用 ∪ 定时禁用", () => {
  it("并集去重，且定时生效时才并入", async () => {
    await db.disableModels("openai", ["gpt-4"]); // 手动禁用
    const repo = globalThis.__msRepo;
    await repo.createModelSchedule("openai", {
      modelIds: ["gpt-4o", "gpt-4"], // gpt-4 重复
      days: [],
      start: "09:00",
      end: "11:00",
    });

    const inWindow = await sched.getEffectiveDisabledModels(at(1, 10, 0));
    expect(inWindow.openai).toEqual(expect.arrayContaining(["gpt-4", "gpt-4o"]));
    expect(new Set(inWindow.openai).size).toBe(2); // 去重

    const outWindow = await sched.getEffectiveDisabledModels(at(1, 20, 0));
    expect(outWindow.openai).toEqual(["gpt-4"]); // 定时部分失效，手动仍在
  });

  it("isModelScheduledDisabled 只反映定时层", async () => {
    expect(await sched.isModelScheduledDisabled("openai", "gpt-4o", at(1, 10, 0))).toBe(true);
    expect(await sched.isModelScheduledDisabled("openai", "gpt-4o", at(1, 20, 0))).toBe(false);
  });

  it("空规则时生效集合等于手动禁用", async () => {
    const eff = await sched.getEffectiveDisabledModels(at(1, 10, 0));
    expect(eff.openai).toEqual(expect.arrayContaining(["gpt-4"]));
  });
});

describe("modelScheduleRepo CRUD + 归一化", () => {
  it("创建/更新/删除规则", async () => {
    const repo = globalThis.__msRepo;
    const created = await repo.createModelSchedule("anthropic", {
      modelIds: ["claude-opus"],
      days: [1, 2],
      start: "09:00",
      end: "11:00",
      note: "高峰期避开",
    });
    expect(created.id).toBeDefined();
    expect(created.enabled).toBe(true);

    const list = await repo.getModelSchedulesByProvider("anthropic");
    expect(list.find((r) => r.id === created.id)).toBeDefined();

    const updated = await repo.updateModelSchedule("anthropic", created.id, { enabled: false });
    expect(updated.enabled).toBe(false);

    expect(await repo.deleteModelSchedule("anthropic", created.id)).toBe(true);
    expect(await repo.getModelSchedulesByProvider("anthropic")).toEqual([]);
  });

  it("归一化：非法时间/越界 days 过滤，modelIds 去重", async () => {
    const repo = globalThis.__msRepo;
    const r = await repo.createModelSchedule("p1", {
      modelIds: ["m1", "m1", ""],
      days: [0, 6, 9, -1],
      start: "25:00",
      end: "11:60",
    });
    expect(r.modelIds).toEqual(["m1"]);
    expect(r.days).toEqual([0, 6]);
    expect(r.start).toBeNull();
    expect(r.end).toBeNull();
    // 非法时间规则永不生效（fail-safe）
    expect(sched.isRuleActive(r, at(1, 10, 0))).toBe(false);
  });

  it("replaceModelSchedules 全量替换", async () => {
    const repo = globalThis.__msRepo;
    const next = await repo.replaceModelSchedules("p2", [
      { modelIds: ["x"], days: [], start: "00:00", end: "23:59" },
    ]);
    expect(next).toHaveLength(1);
    expect(await repo.getModelSchedulesByProvider("p2")).toHaveLength(1);
    await repo.replaceModelSchedules("p2", []);
    expect(await repo.getModelSchedulesByProvider("p2")).toEqual([]);
  });
});
