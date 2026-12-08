import { describe, expect, it } from "vitest";
import { DefaultExecutor } from "../../open-sse/executors/default.js";

describe("Mistral Vibe allowance metadata quirk", () => {
  const executor = new DefaultExecutor("mistral");

  it("injects metadata.call_source=vibe_code without mutating input", () => {
    const body = { model: "mistral-large-latest", messages: [{ role: "user", content: "hi" }] };
    const out = executor.transformRequest("mistral-large-latest", body, true, {});
    expect(out.metadata).toEqual({ call_source: "vibe_code" });
    expect(body.metadata).toBeUndefined();
  });

  it("merges with existing metadata and respects explicit non-empty call_source", () => {
    const withExtra = executor.transformRequest("mistral-large-latest", {
      model: "mistral-large-latest",
      messages: [],
      metadata: { user_id: "u1", call_source: "" },
    }, true, {});
    expect(withExtra.metadata).toEqual({ user_id: "u1", call_source: "vibe_code" });

    const withExplicit = executor.transformRequest("mistral-large-latest", {
      model: "mistral-large-latest",
      messages: [],
      metadata: { call_source: "custom" },
    }, true, {});
    expect(withExplicit.metadata).toEqual({ call_source: "custom" });
  });

  it("does not inject metadata for other providers", () => {
    const out = new DefaultExecutor("openai").transformRequest("gpt-4o", {
      model: "gpt-4o",
      messages: [],
    }, true, {});
    expect(out.metadata).toBeUndefined();
  });
});
