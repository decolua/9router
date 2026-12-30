// Mistral Vibe Code CLI integration: pure config helpers shared by the dashboard
// route and the client card (src/lib/cliTools/mistralVibeConfig.js).
import { describe, it, expect } from "vitest";
import { parseTOML, stringifyTOML } from "confbox";
import {
  VIBE_API_KEY_ENV_VAR,
  VIBE_DEFAULT_MAX_CONTEXT_LENGTH,
  applyVibe9RouterConfig,
  isValidVibeApiKey,
  isValidVibeBaseUrl,
  isValidVibeModel,
  normalizeVibeBaseUrl,
  normalizeVibeMaxContextLength,
  readVibeEnvValue,
  removeVibe9RouterConfig,
  removeVibeEnvValue,
  summarizeVibeConfig,
  upsertVibeEnvValue,
} from "@/lib/cliTools/mistralVibeConfig";

const BASE = { baseUrl: "http://127.0.0.1:20128", model: "cc/claude-sonnet-5-5", maxContextLength: 200000 };

describe("mistral-vibe config helpers", () => {
  it("validates inputs without trusting the request body", () => {
    expect(isValidVibeBaseUrl("http://localhost:20128")).toBe(true);
    expect(isValidVibeBaseUrl("https://gw.example.com/v1")).toBe(true);
    expect(isValidVibeBaseUrl("file:///etc/passwd")).toBe(false);
    expect(isValidVibeBaseUrl("javascript:alert(1)")).toBe(false);
    expect(isValidVibeBaseUrl("")).toBe(false);
    expect(isValidVibeApiKey("sk_9router")).toBe(true);
    expect(isValidVibeApiKey("")).toBe(false);
    expect(isValidVibeApiKey("has space")).toBe(false);
    expect(isValidVibeApiKey("line\nbreak")).toBe(false);
    expect(isValidVibeApiKey("#comment")).toBe(false);
    expect(isValidVibeModel("cc/claude-sonnet-5-5")).toBe(true);
    expect(isValidVibeModel("  ")).toBe(false);
    expect(isValidVibeModel('a"\nb')).toBe(false);
  });

  it("normalizes the base URL and context window", () => {
    expect(normalizeVibeBaseUrl("http://h:20128")).toBe("http://h:20128/v1");
    expect(normalizeVibeBaseUrl("http://h:20128/")).toBe("http://h:20128/v1");
    expect(normalizeVibeBaseUrl("http://h:20128/v1/")).toBe("http://h:20128/v1");
    expect(normalizeVibeMaxContextLength(undefined)).toBe(VIBE_DEFAULT_MAX_CONTEXT_LENGTH);
    expect(normalizeVibeMaxContextLength("64000")).toBe(64000);
    expect(normalizeVibeMaxContextLength(10)).toBe(VIBE_DEFAULT_MAX_CONTEXT_LENGTH);
    expect(normalizeVibeMaxContextLength("abc")).toBe(VIBE_DEFAULT_MAX_CONTEXT_LENGTH);
  });

  it("adds the 9router provider and model to an empty config and round-trips through TOML", () => {
    const cfg = applyVibe9RouterConfig({}, BASE);
    expect(cfg.active_model).toBe(BASE.model);
    expect(cfg.providers).toEqual([{ name: "9router", api_base: "http://127.0.0.1:20128/v1", api_key_env_var: VIBE_API_KEY_ENV_VAR, api_style: "openai", backend: "generic" }]);
    expect(cfg.models).toEqual([{ name: BASE.model, provider: "9router", alias: BASE.model, max_context_length: 200000 }]);
    const text = stringifyTOML(cfg);
    expect(text).toContain(`api_key_env_var = "${VIBE_API_KEY_ENV_VAR}"`);
    expect(parseTOML(text)).toEqual(cfg);
  });

  it("merges into an existing config, keeps other providers/models and folds sub-tables", () => {
    const existing = parseTOML([
      'active_model = "ml4-openrouter"',
      "[[providers]]",
      'name = "openrouter"',
      'api_base = "https://openrouter.ai/api/v1"',
      "[[models]]",
      'name = "mistralai/mistral-large-4-0"',
      'provider = "openrouter"',
      'alias = "ml4-openrouter"',
      "[[models]]",
      'name = "cc/old"',
      'provider = "9router"',
      'alias = "cc/old"',
    ].join("\n"));
    const merged = applyVibe9RouterConfig(existing, BASE);
    expect(merged.providers.map((p) => p.name)).toEqual(["openrouter", "9router"]);
    expect(merged.models.map((m) => m.alias)).toEqual(["ml4-openrouter", "cc/old", BASE.model]);
    expect(merged.active_model).toBe(BASE.model);

    // Re-applying the same model updates in place instead of appending.
    const again = applyVibe9RouterConfig(merged, { ...BASE, maxContextLength: 64000 });
    expect(again.models.filter((m) => m.alias === BASE.model)).toHaveLength(1);
    expect(again.models.find((m) => m.alias === BASE.model).max_context_length).toBe(64000);

    // [providers.openrouter] sub-table spelling is kept as an entry.
    const subTable = parseTOML('[providers.openrouter]\napi_base = "https://x/v1"\n');
    const folded = applyVibe9RouterConfig(subTable, BASE);
    expect(folded.providers.map((p) => p.name ?? p)).toEqual(["openrouter", "9router"]);
  });

  it("removes only 9router entries and never leaves active_model dangling", () => {
    const cfg = applyVibe9RouterConfig(parseTOML("[[providers]]\nname = \"openrouter\"\n[[models]]\nname = \"m\"\nprovider = \"openrouter\"\nalias = \"m\"\n"), BASE);
    const after = removeVibe9RouterConfig(cfg);
    expect(after.providers).toEqual([{ name: "openrouter" }]);
    expect(after.models.map((m) => m.alias)).toEqual(["m"]);
    expect(after.active_model).toBeUndefined();
    // Everything gone → no empty arrays left behind.
    const empty = removeVibe9RouterConfig(applyVibe9RouterConfig({}, BASE));
    expect(empty).toEqual({});
    expect(removeVibe9RouterConfig(null)).toBeNull();
  });

  it("summarizes without exposing secrets", () => {
    const cfg = applyVibe9RouterConfig(parseTOML("[[providers]]\nname = \"other\"\napi_key_env_var = \"OTHER_KEY\"\n"), BASE);
    const s = summarizeVibeConfig(cfg);
    expect(s.has9Router).toBe(true);
    expect(s.baseUrl).toBe("http://127.0.0.1:20128/v1");
    expect(s.activeModel).toBe(BASE.model);
    expect(s.activeModelProvider).toBe("9router");
    expect(s.providers).toEqual(["other", "9router"]);
    expect(s.models).toEqual([{ alias: BASE.model, name: BASE.model, maxContextLength: 200000 }]);
    expect(JSON.stringify(s)).not.toMatch(/api_key|OTHER_KEY/);
    expect(summarizeVibeConfig({}).has9Router).toBe(false);
  });

  it("upserts and removes the .env key while preserving other lines and comments", () => {
    const env = "# vibe env\nOTHER=1\n\nexport NINEROUTER_API_KEY=old\nQUOTED=\"x\"\n";
    const up = upsertVibeEnvValue(env, VIBE_API_KEY_ENV_VAR, "sk_new");
    expect(up).toBe("# vibe env\nOTHER=1\n\nNINEROUTER_API_KEY=sk_new\nQUOTED=\"x\"\n");
    expect(up.split("sk_new")).toHaveLength(2);
    expect(readVibeEnvValue(up, VIBE_API_KEY_ENV_VAR)).toBe("sk_new");
    expect(readVibeEnvValue(up, "QUOTED")).toBe("x");
    expect(readVibeEnvValue(up, "MISSING")).toBeNull();
    expect(readVibeEnvValue(null, VIBE_API_KEY_ENV_VAR)).toBeNull();
    const removed = removeVibeEnvValue(up, VIBE_API_KEY_ENV_VAR);
    expect(removed).toBe("# vibe env\nOTHER=1\n\nQUOTED=\"x\"\n");
    expect(upsertVibeEnvValue("", VIBE_API_KEY_ENV_VAR, "k")).toBe("NINEROUTER_API_KEY=k\n");
    expect(upsertVibeEnvValue("A=1", VIBE_API_KEY_ENV_VAR, "k")).toBe("A=1\nNINEROUTER_API_KEY=k\n");
    // A file without a trailing newline gets one.
    expect(upsertVibeEnvValue("A=1", "A", "2")).toBe("A=2\n");
    expect(removeVibeEnvValue("NINEROUTER_API_KEY=k\n", VIBE_API_KEY_ENV_VAR)).toBe("");
  });
});
