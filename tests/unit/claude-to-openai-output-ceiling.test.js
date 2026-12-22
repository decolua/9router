import { describe, it, expect, afterEach } from "vitest";

import "../translator/registerAll.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { translateRequest } from "../../open-sse/translator/index.js";
import { setCatalogSource } from "../../open-sse/providers/capabilities.js";

// The Claude→OpenAI leg used to call adjustMaxTokens(body) with no ceiling, so a
// client cap above the conservative 64000 default was silently halved before the
// OpenAI→Responses leg renamed it to max_output_tokens. translateRequest now
// threads the model’s real maxOutput (via the synced catalog here) through
// translationOptions, mirroring openai-to-claude.
describe("claude→openai output ceiling", () => {
  afterEach(() => setCatalogSource(null));

  const run = (provider, model, maxTokens) =>
    translateRequest(
      FORMATS.CLAUDE,
      FORMATS.OPENAI,
      model,
      { model, max_tokens: maxTokens, messages: [{ role: "user", content: "hi" }] },
      true,
      null,
      provider,
    );

  it("passes a client cap under the model ceiling through unchanged", () => {
    setCatalogSource({
      getModalities: () => null,
      getLimits: (provider, model) =>
        provider === "opencode-go" && model === "muse-ember-1.1" ? { maxOutput: 270000 } : null,
    });
    expect(run("opencode-go", "muse-ember-1.1", 128000).max_tokens).toBe(128000);
  });

  it("caps a client cap above the model ceiling at the ceiling", () => {
    setCatalogSource({
      getModalities: () => null,
      getLimits: (provider, model) =>
        provider === "opencode-go" && model === "muse-ember-1.1" ? { maxOutput: 270000 } : null,
    });
    expect(run("opencode-go", "muse-ember-1.1", 999999).max_tokens).toBe(270000);
  });

  it("falls back to the conservative 64000 default for unknown models", () => {
    expect(run("opencode-go", "no-such-model-xyz", 128000).max_tokens).toBe(64000);
  });
});
