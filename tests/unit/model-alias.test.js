import { describe, expect, it } from "vitest";
import { aliasesForProvider, validateModelAlias } from "@/shared/utils/modelAlias.js";

describe("model aliases", () => {
  it("accepts a bare name pointed at provider/model", () => {
    expect(validateModelAlias(" short-name ", " cu/grok-4.7 ")).toEqual({
      alias: "short-name",
      model: "cu/grok-4.7",
    });
  });

  it("rejects a slash in the alias and a target that is not provider/model", () => {
    expect(validateModelAlias("cu/short-name", "cu/grok-4.7").error).toMatch(/slash/);
    expect(validateModelAlias("short-name", "grok-4.7").error).toMatch(/provider\/model/);
    expect(validateModelAlias("", "cu/grok-4.7").error).toMatch(/required/);
  });

  it("lists aliases for this provider, including ones aimed at a built-in model", () => {
    expect(aliasesForProvider({
      "short-name": "cu/grok-4.7",
      "other": "cx/gpt-5.2",
      "legacy-id": "cursor/legacy-id",
    }, ["cu", "cursor"])).toEqual([
      { alias: "legacy-id", target: "cursor/legacy-id" },
      { alias: "short-name", target: "cu/grok-4.7" },
    ]);
  });
});
