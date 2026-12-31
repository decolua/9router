import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getPreferredLocale, savePreferredLocale } from "../../src/i18n/preference.js";
import { initRuntimeI18n, reloadTranslations, translate } from "../../src/i18n/runtime.js";

const source = readFileSync(new URL("../../public/i18n/literals/fa.json", import.meta.url), "utf8");
const persian = JSON.parse(source);

describe("Persian dashboard localization", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("has unique translations for sign-in, language selection and API controls", () => {
    const keys = Array.from(source.matchAll(/^\s*("(?:[^"\\]|\\.)*")\s*:/gm), ([, key]) => JSON.parse(key));
    expect(new Set(keys).size).toBe(keys.length);
    expect(persian).toMatchObject({
      "Enter password": "رمز عبور را وارد کنید",
      "Change language": "تغییر زبان",
      "API Endpoint": "نشانی اتصال API",
      "All models": "همهٔ مدل‌ها",
      "Open Settings": "باز کردن تنظیمات",
    });
  });

  it("restores English labels after switching from Persian and leaves code and language names intact", async () => {
    const storage = new Map();
    const attributes = new Map([["aria-label", "Change language"]]);
    const button = {
      tagName: "BUTTON",
      hasAttribute: (name) => attributes.has(name),
      getAttribute: (name) => attributes.get(name),
      setAttribute: (name, value) => attributes.set(name, value),
    };
    const label = { parentElement: button, nodeValue: " API Endpoint " };
    const code = { parentElement: { tagName: "CODE" }, nodeValue: "All models" };
    const name = {
      parentElement: { hasAttribute: (attr) => attr === "data-i18n-skip" },
      nodeValue: "English",
    };
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key) => storage.get(key) ?? null,
        setItem: (key, value) => storage.set(key, value),
      },
    });
    vi.stubGlobal("document", {
      cookie: "",
      body: button,
      querySelectorAll: () => [button],
      createTreeWalker: () => {
        const nodes = [label, code, name];
        return { nextNode: () => nodes.shift() ?? null };
      },
    });
    vi.stubGlobal("NodeFilter", { SHOW_TEXT: 4 });
    vi.stubGlobal("MutationObserver", class {
      observe() {}
      disconnect() {}
    });
    vi.stubGlobal("fetch", vi.fn(async (url) =>
      Response.json(url === "/i18n/literals/fa.json" ? persian : { success: true })
    ));

    await savePreferredLocale("fa");
    await initRuntimeI18n();
    expect(getPreferredLocale()).toBe("fa");
    expect(label.nodeValue).toBe(" نشانی اتصال API ");
    expect(attributes.get("aria-label")).toBe("تغییر زبان");
    expect(code.nodeValue).toBe("All models");
    expect(name.nodeValue).toBe("English");
    expect(translate("/v1/chat/completions")).toBe("/v1/chat/completions");

    await savePreferredLocale("en");
    await reloadTranslations();
    expect(label.nodeValue).toBe(" API Endpoint ");
    expect(attributes.get("aria-label")).toBe("Change language");
  });
});
