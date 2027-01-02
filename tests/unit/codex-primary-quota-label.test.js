import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: vi.fn(),
}));

import { proxyAwareFetch } from "../../open-sse/utils/proxyFetch.js";
import { getCodexUsage } from "../../open-sse/services/usage/codex.js";
import { parseQuotaData } from "@/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js";
import { DEFAULT_LOCALE, LOCALES } from "@/i18n/config.js";
import spanishLabels from "../../public/i18n/literals/es.json";

const RESET_SECONDS = 1_798_900_000;
const quotaWindow = {
  used_percent: 16,
  reset_at: RESET_SECONDS,
};

function mockQuotaResponse(primary, secondary) {
  proxyAwareFetch.mockResolvedValueOnce(Response.json({
    rate_limit: {
      primary_window: { ...quotaWindow, ...primary },
      ...(secondary && { secondary_window: { ...quotaWindow, ...secondary } }),
    },
  }));
}

describe("Codex primary quota label", () => {
  it.each([
    { limit_window_seconds: 604800 },
    { limitWindowSeconds: "604800" },
  ])("labels a seven-day primary window as weekly (%j)", async (primary) => {
    mockQuotaResponse(primary);
    const usage = await getCodexUsage("fixture-token");

    expect(usage.quotas.session.windowSeconds).toBe(604800);
    expect(parseQuotaData("codex", usage)).toEqual([{
      name: "Weekly",
      quotaType: "session",
      used: 16,
      total: 100,
      remaining: 84,
      resetAt: new Date(RESET_SECONDS * 1000).toISOString(),
    }]);
  });

  it("keeps the usual five-hour and weekly labels when both windows are reported", async () => {
    mockQuotaResponse({ limit_window_seconds: 18000 }, { limit_window_seconds: 604800 });
    const usage = await getCodexUsage("fixture-token");

    expect(usage.quotas.session.windowSeconds).toBe(18000);
    expect(usage.quotas.weekly.windowSeconds).toBe(604800);
    expect(parseQuotaData("codex", usage).map(({ name }) => name)).toEqual(["5h", "Weekly"]);
  });

  it.each([undefined, "unknown", -1, 0, 0.5])(
    "keeps the fallback label for an absent or invalid duration (%s)",
    async (duration) => {
      mockQuotaResponse({ limit_window_seconds: duration });
      const usage = await getCodexUsage("fixture-token");

      expect(usage.quotas.session).not.toHaveProperty("windowSeconds");
      expect(parseQuotaData("codex", usage)[0].name).toBe("5h");
    },
  );

  it("uses the Spanish weekly label through the existing dashboard dictionary", () => {
    expect(spanishLabels.Weekly).toBe("Semanal");
  });

  it.each(LOCALES.filter((locale) => locale !== DEFAULT_LOCALE))(
    "provides a localized weekly label for %s",
    (locale) => {
      const dictionaryUrl = new URL(`../../public/i18n/literals/${locale}.json`, import.meta.url);
      const { Weekly } = JSON.parse(readFileSync(dictionaryUrl, "utf8"));

      expect(Weekly).toEqual(expect.stringMatching(/\S/));
      expect(Weekly).not.toBe("Weekly");
    },
  );
});
