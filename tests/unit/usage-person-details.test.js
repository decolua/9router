import { expect, it } from "vitest";
import { claudePieItems, keyDetails, modelPieItems, periodTotals, pieSlices } from "../../src/shared/utils/usageGrouping.js";

it("adds up only the rows of one API key, most expensive model first", () => {
  const row = (keyId, rawModel, cost, lastUsed) => ({ keyId, keyName: "same name", rawModel, requests: 2, promptTokens: 100, cachedTokens: 60, completionTokens: 5, cost, lastUsed });
  // older rows only know the day they were last used
  const rows = { 1: row("a", "cheap", 1, "2026-12-26T01:00:00.000Z"), 2: row("a", "costly", 9, "2026-12-24"), 3: row("b", "other", 50, "2026-12-27"), 4: row(undefined, "deleted key", 70, "2026-12-27") };
  const { models, ...totals } = keyDetails(rows, "a");
  expect(models.map((m) => m.rawModel)).toEqual(["costly", "cheap"]);
  expect(totals).toEqual({ requests: 4, input: 200, cached: 120, output: 10, cost: 10, lastUsed: "2026-12-26T01:00:00.000Z" });
  expect(keyDetails(undefined, "a")).toMatchObject({ models: [], requests: 0, lastUsed: null });
});

it("adds up cost and tokens for today, 7 days, 30 days and all time", () => {
  const days = Array.from({ length: 40 }, () => ({ cost: 1, tokens: 10 })).concat({ cost: 5, tokens: 50 });
  expect(periodTotals(days).map((p) => [p.label, p.cost, p.tokens])).toEqual([["Today", 5, 50], ["7 days", 11, 110], ["30 days", 34, 340], ["All time", 45, 450]]);
  expect(periodTotals([{ cost: 2 }, { cost: 3 }]).map((p) => p.cost)).toEqual([3, 5, 5, 5]);
  expect(periodTotals([]).map((p) => p.cost)).toEqual([0, 0, 0, 0]);
});

it("lays out pie slices biggest first and labels the ones with room", () => {
  const items = [{ name: "tiny", cost: 1, tokens: 5 }, { name: "deepseek-v4.1-flash-1214", cost: 74, tokens: 1 }, { name: "mid", cost: 25, tokens: 2 }, { name: "free", cost: 0, tokens: 9 }];
  const { slices, cost, tokens } = pieSlices(items);
  expect([slices.map((s) => s.name), slices.map((s) => s.share), cost, tokens]).toEqual([["deepseek-v4.1-flash-1214", "mid", "tiny", "free"], [74, 25, 1, 0], 100, 17]);
  expect(slices.map((s) => s.label?.lines)).toEqual([["deepseek-v4.1-", "flash-1214"], ["mid"], undefined, undefined]);
  expect(pieSlices([{ name: "half", cost: 1, tokens: 0 }, { name: "rest", cost: 1, tokens: 0 }]).slices.map((s) => s.path)).toEqual(["M50 50L50 1A49 49 0 0 1 50 99Z", "M50 50L50 99A49 49 0 0 1 50 1Z"]);
  expect(pieSlices([{ name: "only", cost: 3, tokens: 1 }]).slices[0]).toMatchObject({ share: 100, label: { x: 50, y: 83 } });
  expect(pieSlices([])).toEqual({ slices: [], cost: 0, tokens: 0 });
});

it("joins routes of one model and folds the smallest into Other", () => {
  const row = (rawModel, cost) => ({ rawModel, cost, promptTokens: 10, completionTokens: 1 });
  const items = modelPieItems({ 1: row("google/neon", 5), 2: row("neon", 2), 3: row("b", 3), 4: row("c", 2), 5: row("d", 1) }, 2);
  expect(items.map((i) => [i.name, i.cost, i.tokens])).toEqual([["neon", 7, 22], ["b", 3, 11], ["Other (2)", 3, 22]]);
});

it("splits the weekly Claude limit into people, other use and what is left", () => {
  const people = [{ id: "a", name: "ann" }, { id: "b", name: "bob" }], byKey = { a: 5, b: 20 };
  const parts = (...args) => pieSlices(claudePieItems(...args)).slices.map((s) => [s.name, Math.round(s.share)]);
  expect(parts(40, byKey, people, "Other use")).toEqual([["bob", 20], ["Other use", 15], ["ann", 5], ["Left", 60]]);
  expect(parts(25, byKey, people, "Other use")).toEqual([["bob", 20], ["ann", 5], ["Left", 75]]);
  expect(parts(40, byKey, [people[0]], "Everyone else")).toEqual([["Everyone else", 35], ["ann", 5], ["Left", 60]]);
  expect(parts(100, {}, [], "Other use")).toEqual([["Other use", 100], ["Left", 0]]);
});
