import { describe, it, expect } from "vitest";
import { formatComboShare, splitModelPrefix, getProviderMeta } from "../../src/shared/utils/comboShare.js";

describe("combo sharing formatter", () => {
  it("splits model prefixes correctly", () => {
    expect(splitModelPrefix("cu/composer-2.5")).toEqual({
      prefix: "cu",
      rawModel: "composer-2.5",
      isPrefixed: true,
    });
    expect(splitModelPrefix("gpt-4o")).toEqual({
      prefix: "",
      rawModel: "gpt-4o",
      isPrefixed: false,
    });
    expect(splitModelPrefix("")).toEqual({
      prefix: "",
      rawModel: "",
      isPrefixed: false,
    });
  });

  it("resolves provider metadata with active connections fallback", () => {
    const active = [{ provider: "cu", name: "Cursor Pro Account" }];
    const meta = getProviderMeta("cu", active);
    expect(meta.label).toBe("Cursor Pro Account");

    const directMeta = getProviderMeta("", []);
    expect(directMeta.label).toBe("Direct / Alias");
  });

  it("formats combo models in Discord markdown grouped by provider", () => {
    const formatted = formatComboShare({
      name: "coding-trio",
      models: ["cu/composer-2.5", "cu/cursor-small", "oc/mimo-v2.6-flash-free"],
      health: {
        "cu/composer-2.5": { state: "alive", latencyMs: 250 },
        "cu/cursor-small": { state: "dead", reason: "model not found" },
      },
      format: "discord",
    });

    expect(formatted).toContain("### 🤖 coding-trio (3 models)");
    expect(formatted).toContain("- `cu/composer-2.5` — `OK 250ms`");
    expect(formatted).toContain("- `cu/cursor-small` — `dead`");
    expect(formatted).toContain("oc/");
  });

  it("supports clean text and raw list formats", () => {
    const plain = formatComboShare({
      name: "my-combo",
      models: ["cu/composer-2.5", "oc/mimo"],
      format: "plain",
    });
    expect(plain).toContain("=== my-combo (2 models) ===");
    expect(plain).toContain("  - cu/composer-2.5");

    const list = formatComboShare({
      name: "my-combo",
      models: ["cu/composer-2.5", "oc/mimo"],
      format: "list",
    });
    expect(list).toBe("cu/composer-2.5\noc/mimo");
  });

  it("filters only alive models when onlyAlive is true", () => {
    const aliveOnly = formatComboShare({
      name: "test",
      models: ["a/1", "b/2"],
      health: {
        "a/1": { state: "alive", latencyMs: 120 },
        "b/2": { state: "dead" },
      },
      onlyAlive: true,
      format: "list",
    });
    expect(aliveOnly).toBe("a/1");
  });
});
