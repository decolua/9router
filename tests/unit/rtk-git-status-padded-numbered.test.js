// rtk git-status autodetect: a 6-wide right-padded "N|content" gutter must not
// be mistaken for `git status --porcelain`. Crush's View tool emits
// `%6s|content`; with line numbers >= 100 and a large result, RE_PORCELAIN
// matches `' ' ' ' ' '`, isMostlyPorcelain fires, and gitStatus replaces the
// whole tool result with "clean — nothing to commit". (#5957)
import { describe, it, expect } from "vitest";
import { autoDetectFilter } from "../../open-sse/rtk/autodetect.js";
import { gitStatus } from "../../open-sse/rtk/filters/gitStatus.js";

// 40 lines, 6-wide padded number + "|", past MIN_COMPRESS_SIZE.
function paddedNumberedView() {
  const lines = [];
  for (let i = 0; i < 40; i++) {
    lines.push(String(200 + i).padStart(6, " ") + "|func foo() error { return nil }");
  }
  return lines.join("\n");
}

describe("rtk git-status autodetect vs padded numbered output (#5957)", () => {
  it("does not treat padded line-numbered tool output as git porcelain", () => {
    const text = paddedNumberedView();

    expect(autoDetectFilter(text)?.filterName).not.toBe("git-status");
  });

  it("gitStatus returns padded numbered output unchanged", () => {
    const text = paddedNumberedView();

    expect(gitStatus(text)).toBe(text);
  });

  it("still detects real git porcelain output", () => {
    const porcelain = ["## main", " M src/a.js", "?? new.txt", "A  src/b.js"].join("\n");

    expect(autoDetectFilter(porcelain)?.filterName).toBe("git-status");
    expect(gitStatus(porcelain)).toContain("Modified");
  });

  it("still compacts a clean git status", () => {
    const clean = ["On branch main", "nothing to commit, working tree clean"].join("\n");

    expect(gitStatus(clean)).toContain("clean — nothing to commit");
  });
});
