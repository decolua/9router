import { describe, expect, it } from "vitest";
import { aliasesForProvider, validateModelAlias } from "@/shared/utils/modelAlias.js";

describe("model aliases", () => {
  it("accepts a bare name pointed at provider/model", () => {
    expect(validateModelAlias(" short-name ", " cu/grok-4.7 ")).toEqual({
      alias: "short-name",
      model: "cu/grok-4.7",
    });
  });

  it("accepts prefix/name and rejects a provider prefix", () => {
    expect(validateModelAlias("prefix/model-id", "cu/model-id", new Set(["cu", "cursor"]))).toEqual({
      alias: "prefix/model-id",
      model: "cu/model-id",
    });
    expect(validateModelAlias("cu/model-id", "cu/model-id", new Set(["cu", "cursor"])).error).toMatch(/provider/);
    expect(validateModelAlias("prefix/a/b", "cu/model-id").error).toMatch(/prefix\/name/);
    expect(validateModelAlias("short-name", "grok-4.7").error).toMatch(/provider\/model/);
    expect(validateModelAlias("", "cu/grok-4.7").error).toMatch(/required/);
  });

  it("lists aliases for this provider, including ones aimed at a built-in model", () => {
    expect(aliasesForProvider({
      "short-name": "cu/grok-4.7",
      "prefix/model-id": "cu/model-id",
      "other": "cx/gpt-5.2",
      "legacy-id": "cursor/legacy-id",
    }, ["cu", "cursor"])).toEqual([
      { alias: "legacy-id", target: "cursor/legacy-id" },
      { alias: "prefix/model-id", target: "cu/model-id" },
      { alias: "short-name", target: "cu/grok-4.7" },
    ]);
  });
});
