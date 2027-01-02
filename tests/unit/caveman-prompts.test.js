import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CAVEMAN_LEVELS, CAVEMAN_PROMPTS } from "../../open-sse/rtk/cavemanPrompts.js";
import { PONYTAIL_LEVELS, PONYTAIL_PROMPTS } from "../../open-sse/rtk/ponytailPrompt.js";

const LEVEL_KEYS = [
  CAVEMAN_LEVELS.LITE,
  CAVEMAN_LEVELS.FULL,
  CAVEMAN_LEVELS.ULTRA,
  CAVEMAN_LEVELS.WENYAN_LITE,
  CAVEMAN_LEVELS.WENYAN,
  CAVEMAN_LEVELS.WENYAN_ULTRA,
];

describe("Caveman prompt coverage", () => {
  it("every level key has matching prompt and vice versa", () => {
    const levelValues = Object.values(CAVEMAN_LEVELS);
    for (const key of LEVEL_KEYS) {
      expect(levelValues).toContain(key);
    }
    for (const value of levelValues) {
      expect(LEVEL_KEYS).toContain(value);
    }
  });

  it("has a prompt string for every level", () => {
    for (const level of LEVEL_KEYS) {
      expect(typeof CAVEMAN_PROMPTS[level]).toBe("string");
      expect(CAVEMAN_PROMPTS[level].length).toBeGreaterThan(0);
    }
  });

  it("adds no-invented-abbreviations guidance to every level", () => {
    for (const level of LEVEL_KEYS) {
      expect(CAVEMAN_PROMPTS[level]).toMatch(/no invented abbreviations|invented abbreviations not/i);
    }
  });

  it("adds preserve-user-language guidance to every level", () => {
    for (const level of LEVEL_KEYS) {
      expect(CAVEMAN_PROMPTS[level]).toMatch(/preserve.*language|user's language|compress the style, not the language/i);
    }
  });

  it("adds no-self-reference guidance to every level", () => {
    for (const level of LEVEL_KEYS) {
      expect(CAVEMAN_PROMPTS[level]).toMatch(/no self-reference|no "caveman mode on"|no prefix, no announcement|no "文言模式啟"/i);
    }
  });

  it("adds no-decorative-emoji guidance to every level", () => {
    for (const level of LEVEL_KEYS) {
      expect(CAVEMAN_PROMPTS[level]).toMatch(/no decorative (tables or )?emoji|no prefix, no announcement|no "文言模式啟"/i);
    }
  });

  it("includes updated upstream floor rules on every level", () => {
    for (const level of LEVEL_KEYS) {
      expect(CAVEMAN_PROMPTS[level]).toMatch(/never drop not\/never\/no\/only\/except|not\/never\/no\/only\/except|不, 非, 勿, 未, 毋/);
      expect(CAVEMAN_PROMPTS[level]).toMatch(/never delete or shorten/i);
      expect(CAVEMAN_PROMPTS[level]).toMatch(/changed lines plus (1-2 lines of )?context/i);
    }
  });
});

describe("Caveman internal consistency", () => {
  it("no level uses Unicode arrow (SHARED_NO_DECORATION bans arrow shorthand)", () => {
    // SHARED_NO_DECORATION uses ASCII -> to quote the banned pattern.
    // Unicode → is the character old ULTRA used in "Pattern: [thing] → [result]".
    // Verify no level now uses it.
    for (const level of LEVEL_KEYS) {
      expect(CAVEMAN_PROMPTS[level]).not.toContain("→");
    }
  });

  it("wenyan levels do not claim fixed character reduction percentages", () => {
    expect(CAVEMAN_PROMPTS[CAVEMAN_LEVELS.WENYAN]).not.toContain("80-90%");
    expect(CAVEMAN_PROMPTS[CAVEMAN_LEVELS.WENYAN]).toContain("never claim them");
  });
});

describe("Caveman ULTRA targeted sync", () => {
  it("does not encourage invented abbreviations", () => {
    const ultra = CAVEMAN_PROMPTS[CAVEMAN_LEVELS.ULTRA];
    expect(ultra).not.toContain("req/res/fn/impl");
    expect(ultra).not.toContain("Abbreviate (DB/auth/config/req/res/fn/impl)");
  });

  it("does not encourage arrow shorthand", () => {
    const ultra = CAVEMAN_PROMPTS[CAVEMAN_LEVELS.ULTRA];
    expect(ultra).not.toContain("use arrows for causality");
    expect(ultra).not.toContain("X → Y");
  });
});

describe("Ponytail prompt coverage", () => {
  const levels = Object.values(PONYTAIL_LEVELS);

  it("uses updated shortcut marker and codebase-reuse rung", () => {
    for (const level of levels) {
      expect(PONYTAIL_PROMPTS[level]).toContain("shortcut: <the limit>, <when to upgrade>");
      expect(PONYTAIL_PROMPTS[level]).not.toContain("ponytail:");
      expect(PONYTAIL_PROMPTS[level]).toContain("Already in this codebase");
      expect(PONYTAIL_PROMPTS[level]).toContain("calibration real hardware needs");
      expect(PONYTAIL_PROMPTS[level]).not.toContain("→");
    }
  });

  it("ultra pushes back before building", () => {
    expect(PONYTAIL_PROMPTS[PONYTAIL_LEVELS.ULTRA]).toMatch(/push back before building/i);
  });
});

describe("promptStore GitHub fetch/install", () => {
  let tmpDir;
  let originalDataDir;
  let store;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-prompt-store-"));
    originalDataDir = process.env.DATA_DIR;
    process.env.DATA_DIR = tmpDir;
    vi.resetModules();
    store = await import("../../open-sse/rtk/promptStore.js");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("falls back to bundled prompts and installs/resets GitHub overrides", async () => {
    expect(store.getPromptText("ponytail", "full")).toBe(PONYTAIL_PROMPTS.full);
    expect(store.getPromptStatus("ponytail").source).toBe("bundled");

    const sha = "1234567890abcdef1234567890abcdef12345678";
    const mockFetch = vi.fn(async (url) => {
      if (url.includes("api.github.com/repos/DietrichGebert/ponytail/commits")) {
        return new Response(
          JSON.stringify([{ sha, commit: { committer: { date: "2026-10-16T07:43:16Z" } } }]),
          { status: 200 }
        );
      }
      if (url.includes(`raw.githubusercontent.com/DietrichGebert/ponytail/${sha}/skills/ponytail/SKILL.md`)) {
        return new Response("---\nname: ponytail\n---\n\n# Ponytail\nFresh upstream body.\n\n## Why\nSkip this section.\n\n## Levels\nSkip table.", { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", mockFetch);

    const check = await store.checkPromptUpdate("ponytail");
    expect(check.hasUpdate).toBe(true);
    expect(check.latestSha).toBe(sha);

    const installed = await store.installLatestPrompt("ponytail");
    expect(installed.source).toBe("github");
    expect(installed.installedSha).toBe(sha);
    expect(installed.hasUpdate).toBe(false);
    expect(store.getPromptText("ponytail", "full")).toContain("Fresh upstream body.");
    expect(store.getPromptText("ponytail", "full")).not.toContain("name: ponytail");
    expect(store.getPromptText("ponytail", "full")).not.toContain("Skip this section.");
    expect(store.getPromptText("ponytail", "full")).not.toContain("Skip table.");

    const recheck = await store.checkPromptUpdate("ponytail");
    expect(recheck.hasUpdate).toBe(false);

    const reset = store.resetPromptToBundled("ponytail");
    expect(reset.source).toBe("bundled");
    expect(store.getPromptText("ponytail", "full")).toBe(PONYTAIL_PROMPTS.full);
  });
});
