import { describe, expect, it } from "vitest";
import { buildKnownPrefixes, splitDeadCustomModels, LOCAL_ALIAS_TO_ID } from "@/shared/utils/deadModels.js";

describe("dead custom-model detection", () => {
  it("keeps a custom model whose prefix is a registry id, alias or uiAlias", () => {
    const registry = [{ id: "openrouter", alias: "openrouter", uiAlias: "or", aliases: ["ort"] }];
    const known = buildKnownPrefixes(registry, []);
    const { dead, live } = splitDeadCustomModels(
      [
        { providerAlias: "openrouter", id: "a", type: "llm" },
        { providerAlias: "or", id: "b", type: "llm" },
        { providerAlias: "ort", id: "c", type: "llm" },
      ],
      known,
    );
    expect(dead).toEqual([]);
    expect(live).toHaveLength(3);
  });

  it("keeps a custom model stored under a live provider-node id or prefix", () => {
    const nodes = [{ id: "openai-compatible-chat-abc", prefix: "mynode" }];
    const known = buildKnownPrefixes([], nodes);
    const { dead, live } = splitDeadCustomModels(
      [
        { providerAlias: "openai-compatible-chat-abc", id: "a", type: "llm" },
        { providerAlias: "mynode", id: "b", type: "llm" },
      ],
      known,
    );
    expect(dead).toEqual([]);
    expect(live).toHaveLength(2);
  });

  it("flags a custom model whose compatible node was deleted as dead", () => {
    const nodes = [{ id: "openai-compatible-chat-abc", prefix: "mynode" }];
    const known = buildKnownPrefixes([{ id: "openrouter", alias: "openrouter" }], nodes);
    const { dead, live } = splitDeadCustomModels(
      [
        { providerAlias: "openai-compatible-chat-deleted", id: "a", type: "llm" },
        { providerAlias: "ghost", id: "b", type: "llm" },
        { providerAlias: "mynode", id: "c", type: "llm" },
      ],
      known,
    );
    expect(dead.map((m) => m.providerAlias)).toEqual(["openai-compatible-chat-deleted", "ghost"]);
    expect(live.map((m) => m.providerAlias)).toEqual(["mynode"]);
  });

  it("treats local aliases (xmtp/xiaomi-tokenplan) as resolvable", () => {
    const known = buildKnownPrefixes([], []);
    expect(known.has("xmtp")).toBe(true);
    expect(known.has("xiaomi-tokenplan")).toBe(true);
    expect(Object.keys(LOCAL_ALIAS_TO_ID)).toContain("xmtp");
  });

  it("skips rows with no providerAlias instead of counting them dead", () => {
    const known = buildKnownPrefixes([], []);
    const { dead, live } = splitDeadCustomModels([{ id: "a" }, null], known);
    expect(dead).toEqual([]);
    expect(live).toEqual([]);
  });
});
