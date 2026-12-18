import { describe, it, expect } from "vitest";
import {
  collectProbeTargets,
  partitionProbeResults,
  mergeAliveIntoCombo,
  dropModels,
  reconcileDisabledModels,
  groupByProvider,
} from "@/shared/utils/updateAllModels.js";

describe("Update all — probe target collection", () => {
  it("routes custom models through providerAlias and built-ins through provider", () => {
    const targets = collectProbeTargets([
      { providerAlias: "oc", id: "mimo-v2.6-flash-free" },
      { provider: "openrouter", model: "z-ai/glm-5.3" },
      { fullModel: "nvidia/deepseek-ai/deepseek-v4.1-flash" },
    ]);
    expect(targets).toEqual([
      "oc/mimo-v2.6-flash-free",
      "openrouter/z-ai/glm-5.3",
      "nvidia/deepseek-ai/deepseek-v4.1-flash",
    ]);
  });

  it("deduplicates a built-in shadowed by its custom override", () => {
    const targets = collectProbeTargets([
      { provider: "openrouter", model: "z-ai/glm-5.3" },
      { providerAlias: "openrouter", id: "z-ai/glm-5.3" },
    ]);
    expect(targets).toEqual(["openrouter/z-ai/glm-5.3"]);
  });

  it("drops entries with no provider prefix and empty input", () => {
    expect(collectProbeTargets([{ id: "bare-name" }, null, {}])).toEqual([]);
    expect(collectProbeTargets()).toEqual([]);
  });
});

describe("Update all — verdict partition", () => {
  it("removes only dead, never an error", () => {
    const { alive, dead, error } = partitionProbeResults([
      { model: "a/one", state: "alive" },
      { model: "a/two", state: "dead" },
      { model: "a/three", state: "error", category: "rate_limit" },
      { model: "a/four", state: "error", category: "auth" },
      { model: "a/five", state: "unprobed" },
    ]);
    expect(dead).toEqual(["a/two"]);
    expect(alive).toEqual(["a/one"]);
    expect(error).toEqual(["a/three", "a/four", "a/five"]);
  });

  it("keeps a provider-wide failure out of the dead set", () => {
    const { dead, error } = partitionProbeResults([
      { model: "p/x", state: "error", providerWide: true, category: "provider_broken" },
    ]);
    expect(dead).toEqual([]);
    expect(error).toEqual(["p/x"]);
  });
});

describe("Update all — combo merge", () => {
  it("appends survivors below the configured order", () => {
    const { models, added } = mergeAliveIntoCombo(
      ["vy/deepseek-v4.1", "amd/DeepSeek-V4-Flash"],
      ["oc/mimo-v2.6-flash-free", "nvidia/deepseek-v4.1-flash"],
    );
    expect(models).toEqual([
      "vy/deepseek-v4.1",
      "amd/DeepSeek-V4-Flash",
      "oc/mimo-v2.6-flash-free",
      "nvidia/deepseek-v4.1-flash",
    ]);
    expect(added).toEqual(["oc/mimo-v2.6-flash-free", "nvidia/deepseek-v4.1-flash"]);
  });

  it("never reorders or duplicates an entry already in the combo", () => {
    const existing = ["b/second", "a/first"];
    const { models, added } = mergeAliveIntoCombo(existing, ["a/first", "c/third"]);
    expect(models).toEqual(["b/second", "a/first", "c/third"]);
    expect(added).toEqual(["c/third"]);
  });

  it("is idempotent, so a second run adds nothing", () => {
    const first = mergeAliveIntoCombo(["a/one"], ["b/two"]);
    const second = mergeAliveIntoCombo(first.models, ["b/two"]);
    expect(second.added).toEqual([]);
    expect(second.models).toEqual(["a/one", "b/two"]);
  });

  it("drops a dead member the catalogue delete cannot reach", () => {
    const combo = ["vy/deepseek-v4.1", "ghost-provider/nope", "oc/mimo-v2.6-flash-free"];
    const survivors = dropModels(combo, ["ghost-provider/nope"]);
    expect(survivors).toEqual(["vy/deepseek-v4.1", "oc/mimo-v2.6-flash-free"]);
    expect(combo).toHaveLength(3);
    expect(dropModels(combo, [])).toEqual(combo);
    expect(dropModels()).toEqual([]);
  });

  it("un-disables what the run proved responsive and drops what it deleted", () => {
    const disabled = ["oc/mimo-v2.6-flash-free", "vy/deepseek-v4.1", "ghost-provider/nope"];
    const out = reconcileDisabledModels(disabled, ["ghost-provider/nope"], ["oc/mimo-v2.6-flash-free"]);
    expect(out).toEqual(["vy/deepseek-v4.1"]);
    // An operator's own switch-off is never reversed by this action.
    expect(reconcileDisabledModels(disabled, [], [])).toEqual(disabled);
    expect(reconcileDisabledModels()).toEqual([]);
  });
});

describe("Update all — provider grouping", () => {
  it("groups by the prefix before the first slash", () => {
    const groups = groupByProvider([
      "oc/mimo-v2.6-flash-free",
      "oc/deepseek-v4.1-flash-free",
      "nvidia/deepseek-ai/deepseek-v4.1-flash",
    ]);
    expect(groups.get("oc")).toEqual(["mimo-v2.6-flash-free", "deepseek-v4.1-flash-free"]);
    expect(groups.get("nvidia")).toEqual(["deepseek-ai/deepseek-v4.1-flash"]);
  });

  it("drops a prefix-less entry instead of inventing a provider", () => {
    expect(groupByProvider(["bare-name", "/leading"]).size).toBe(0);
  });
});
