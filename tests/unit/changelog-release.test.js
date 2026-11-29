import { describe, expect, it } from "vitest";
import { compareDateReleases, releaseFromHeading } from "../../src/lib/changelogRelease.mjs";

describe("update release markers", () => {
  it("normalizes dated changelog headings and preserves legacy version headings", () => {
    expect(releaseFromHeading("22-11-2026" )).toBe("2026-11-22");
    expect(releaseFromHeading("2026-11-21 Preview")).toBe("2026-11-21");
    expect(releaseFromHeading("v0.5.420 (2026-11-11)")).toBe("v0.5.420");
    expect(releaseFromHeading("v27-11-2026 · 9 commits")).toBe("2026-11-27");
    expect(releaseFromHeading("v27-11-2026")).toBe("2026-11-27");
    expect(releaseFromHeading("unrelated heading")).toBe("");
  });

  it("compares dates without treating different formats as semantic versions", () => {
    expect(compareDateReleases("2026-11-22", "2026-11-21")).toBe(1);
    expect(compareDateReleases("2026-11-21", "2026-11-22")).toBe(-1);
    expect(compareDateReleases("2026-11-22", "2026-11-22")).toBe(0);
    expect(compareDateReleases("2026-11-22", "v0.5.420")).toBeNull();
    expect(compareDateReleases("v0.5.420", "v0.5.419")).toBeUndefined();
  });
});

describe("spliceChangelog", () => {
  it("replaces today's block and keeps every neighbour", async () => {
    const { spliceChangelog } = await import("../../scripts/changelogCore.mjs");
    const md = [
      "# 2026-11-29 · 1 changes", "", "## Fixes", "- old", "",
      "---", "",
      "# 2026-11-28 · 2 changes", "", "## Fixes", "- keep", "",
      "---", "",
      "# 2026-11-27 · 1 changes", "", "## Fixes", "- keep2", "",
    ].join("\n");
    const out = spliceChangelog(md, "# 2026-11-29 · 9 changes\n\n## Fixes\n- new", { version: "v29-11-2026", date: "2026-11-29" });
    expect(out).not.toContain("- old");
    expect(out).toContain("- keep");
    expect(out).toContain("- keep2");
    expect(out.match(/# 2026-11-29/g)).toHaveLength(1);
  });
});
