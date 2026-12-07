import { describe, it, expect, beforeEach } from "vitest";
import { compressMessages, formatRtkLog, normalizeToolResult } from "../../open-sse/rtk/index.js";
import { gitDiff } from "../../open-sse/rtk/filters/gitDiff.js";
import { gitStatus } from "../../open-sse/rtk/filters/gitStatus.js";
import { grep } from "../../open-sse/rtk/filters/grep.js";
import { find } from "../../open-sse/rtk/filters/find.js";
import { dedupLog } from "../../open-sse/rtk/filters/dedupLog.js";
import { ls } from "../../open-sse/rtk/filters/ls.js";
import { tree } from "../../open-sse/rtk/filters/tree.js";
import { smartTruncate } from "../../open-sse/rtk/filters/smartTruncate.js";
import { readNumbered } from "../../open-sse/rtk/filters/readNumbered.js";
import { searchList } from "../../open-sse/rtk/filters/searchList.js";
import { pytest } from "../../open-sse/rtk/filters/pytest.js";
import { goTest, isGoTestJson } from "../../open-sse/rtk/filters/goTest.js";
import { gitLog } from "../../open-sse/rtk/filters/gitLog.js";
import { autoDetectFilter, detectFilter } from "../../open-sse/rtk/autodetect.js";
import { safeApply } from "../../open-sse/rtk/applyFilter.js";

function makeLongDiff() {
  const lines = ["diff --git a/foo.js b/foo.js", "index abc..def 100644", "--- a/foo.js", "+++ b/foo.js", "@@ -1,3 +1,200 @@"];
  for (let i = 0; i < 200; i++) lines.push(`+added line ${i} ${"x".repeat(20)}`);
  return lines.join("\n");
}

function makeBuildNoise() {
  const lines = [];
  for (let i = 0; i < 200; i++) lines.push(`   Compiling crate_${i} v0.1.${i}`);
  lines.push("    Finished dev [unoptimized] target(s) in 12.3s");
  return lines.join("\n");
}

function makeGitStatus() {
  return [
    "On branch main",
    "Your branch is up to date with 'origin/main'.",
    "",
    "Changes not staged for commit:",
    "  (use \"git add <file>...\" to update what will be committed)",
    "\tmodified:   src/a.js",
    "\tmodified:   src/b.js",
    "\tnew file:   src/c.js",
    "\tdeleted:    src/old.js",
    "",
    "Untracked files:",
    "\tnotes.txt",
    "",
    "no changes added to commit"
  ].join("\n");
}

function makeGrepOutput() {
  const lines = [];
  for (let i = 1; i <= 40; i++) lines.push(`src/foo.js:${i}:const x${i} = "some value here with padding text padding text"`);
  for (let i = 1; i <= 10; i++) lines.push(`src/bar.js:${i}:const y${i} = "another value here with padding padding padding"`);
  return lines.join("\n");
}

function makeFindOutput() {
  const lines = [];
  for (let i = 0; i < 30; i++) lines.push(`./src/a/${i}.js`);
  for (let i = 0; i < 20; i++) lines.push(`./src/b/${i}.js`);
  for (let i = 0; i < 5; i++) lines.push(`./top${i}.md`);
  return lines.join("\n");
}

function makeGitLogOneline() {
  return [
    "abc1234 Add auth middleware",
    "def5678 Fix token refresh race",
    "fedcba9 Update docs"
  ].join("\n");
}

function makeGitLogDefault() {
  return [
    "commit abc1234def5678abc1234def5678abc1234def5",
    "Author: Dev One <dev1@example.com>",
    "Date:   Sun Jul 6 10:00:00 2026 +0700",
    "",
    "    Add auth middleware",
    "",
    "    More body detail should be dropped.",
    "    This is padding that consumes tokens."
  ].join("\n");
}

function makeGitLogGraph() {
  return [
    "* abc1234 Add auth middleware",
    "| * def5678 Fix token refresh race",
    "|/",
    "* fedcba9 Update docs"
  ].join("\n");
}

function makeGitLogGraphDefault() {
  return [
    "*   commit abc1234def5678abc1234def5678abc1234def5",
    "|\\",
    "| * commit def5678abc1234def5678abc1234def5678abc1",
    "|/",
    "|",
    "* commit fedcba9abc1234fedcba9abc1234fedcba9abc1234",
    "Author: Dev One <dev1@example.com>",
    "Date:   Sun Jul 6 10:00:00 2026 +0700",
    "",
    "    Add auth middleware",
    ""
  ].join("\n");
}

function makeGitLogWithMerge() {
  return [
    "commit abc1234def5678abc1234def5678abc1234def5",
    "Merge: abc1234 def5678",
    "Author: Dev One <dev1@example.com>",
    "Date:   Sun Jul 6 10:00:00 2026 +0700",
    "",
    "    Merge branch 'feature'"
  ].join("\n");
}

function makeGitLogWithStats() {
  return [
    "commit abc1234def5678abc1234def5678abc1234def5",
    "Author: Dev One <dev1@example.com>",
    "Date:   Sun Jul 6 10:00:00 2026 +0700",
    "",
    "    Fix typo",
    "",
    " 2 files changed, 15 insertions(+), 3 deletions(-)"
  ].join("\n");
}

function makeGitLogWithEmbeddedDiff() {
  return [
    "commit abc1234def5678abc1234def5678abc1234def5",
    "Author: Dev One <dev1@example.com>",
    "Date:   Sun Jul 6 10:00:00 2026 +0700",
    "",
    "    Fix typo",
    "",
    "diff --git a/src/main.js b/src/main.js"
  ].join("\n");
}

describe("gitLog filter", () => {
  it("compresses git log --oneline without losing commit subjects", () => {
    const input = makeGitLogOneline();
    const out = gitLog(input);
    expect(out).toContain("abc1234");
    expect(out).toContain("Add auth middleware");
    expect(out.length).toBeLessThanOrEqual(input.length);
  });

  it("keeps commit header + subject in default git log, drops body detail", () => {
    const input = makeGitLogDefault();
    const out = gitLog(input);
    expect(out).toContain("commit abc1234def5678abc1234def5678abc1234def5");
    expect(out).toContain("Add auth middleware");
    expect(out).not.toContain("More body detail should be dropped.");
  });

  it("strips graph-only decoration but keeps commit subjects", () => {
    const input = makeGitLogGraph();
    const out = gitLog(input);
    expect(out).toContain("abc1234 Add auth middleware");
    expect(out).toContain("def5678 Fix token refresh race");
    expect(out).not.toContain("|/");
  });

  it("returns empty string for empty input", () => {
    expect(gitLog("")).toBe("");
  });

  it("returns empty string for null/undefined input", () => {
    expect(gitLog(null)).toBe("");
    expect(gitLog(undefined)).toBe("");
  });

  it("handles git log --graph without --oneline (graph-prefixed commit headers)", () => {
    const input = makeGitLogGraphDefault();
    const out = gitLog(input);
    expect(out).toContain("commit abc1234def5678abc1234def5678abc1234def5");
    expect(out).toContain("Add auth middleware");
    // graph decoration dropped, pure-graph branch connectors dropped
    expect(out).not.toContain("|\\");
    expect(out).not.toContain("|/");
  });

  it("drops merge commit line ('Merge: abc1234 def5678')", () => {
    const input = makeGitLogWithMerge();
    const out = gitLog(input);
    expect(out).toContain("commit abc1234def5678abc1234def5678abc1234def5");
    expect(out).toContain("Merge branch 'feature'");
    // "Merge:" line should be dropped (not in output)
    expect(out).not.toContain("Merge:");
  });

  it("keeps stat-summary lines verbatim", () => {
    const input = makeGitLogWithStats();
    const out = gitLog(input);
    expect(out).toContain("2 files changed, 15 insertions(+), 3 deletions(-)");
  });

  it("replaces embedded diff markers with '... diff body omitted'", () => {
    const input = makeGitLogWithEmbeddedDiff();
    const out = gitLog(input);
    expect(out).toContain("diff body omitted");
    // Original diff line replaced
    expect(out).not.toContain("diff --git a/src/main.js b/src/main.js");
  });

  it("truncates beyond maxLines and reports skipped count", () => {
    // Generate 50 commit lines but cap at 20
    const lines = [];
    for (let i = 0; i < 50; i++) {
      lines.push(`commit ${String(i).padStart(40, "0")}`);
    }
    const input = lines.join("\n");
    const out = gitLog(input, 20);
    const outLines = out.split("\n").filter(l => l.length > 0);
    expect(outLines.length).toBeLessThanOrEqual(21); // 20 commits + optional skipped note
    expect(out).toContain("more lines");
  });

  it("preserves input when compressed output inflates", () => {
    // Input shorter than output would be — e.g. tiny log
    const input = "abc\ndef";
    const out = gitLog(input, 10);
    expect(out).toBe(input);
  });
});

describe("RTK filters", () => {
  it("gitDiff truncates hunks beyond 100 lines and preserves file header", () => {
    const input = makeLongDiff();
    const out = gitDiff(input, 500);
    expect(out).toContain("foo.js");
    expect(out).toContain("lines truncated");
    expect(out.length).toBeLessThan(input.length);
  });

  it("gitStatus groups by kind and produces compact output (Rust format)", () => {
    const input = makeGitStatus();
    const out = gitStatus(input);
    expect(out).toContain("* main");
    expect(out).toMatch(/~ Modified: \d+ files/);
    expect(out).toContain("src/a.js");
    expect(out.length).toBeLessThan(input.length);
  });

  it("gitStatus keeps every file (upstream format_status_output does not cap)", () => {
    const input = "On branch main\n" + Array.from({ length: 30 }, (_, i) => `\tmodified:   src/f${i}.js`).join("\n");
    const out = gitStatus(input);
    expect(out).toContain("src/f0.js");
    expect(out).toContain("src/f29.js");
    expect(out).not.toContain("more");
  });

  it("gitStatus keeps long-form untracked files and conflicts", () => {
    const input = [
      "On branch main",
      "",
      "Unmerged paths:",
      "  (fix conflicts and run \"git commit\")",
      "\tboth modified:   src/conflict.js",
      "",
      "Untracked files:",
      "  (use \"git add <file>...\" to include in what will be committed)",
      "\tsrc/new1.js",
      "\tsrc/new2.js",
      "",
      "no changes added to commit"
    ].join("\n");
    const out = gitStatus(input);
    expect(out).toContain("src/conflict.js");
    expect(out).toContain("src/new1.js");
    expect(out).toContain("src/new2.js");
  });

  it("grep groups matches by file and caps per-file lines (Rust format)", () => {
    const input = makeGrepOutput();
    const out = grep(input);
    expect(out).toContain("50 matches in 2F:");
    expect(out).toContain("[file] src/foo.js (40):");
    expect(out).toContain("[file] src/bar.js (10):");
    expect(out).toMatch(/\+\d+/); // overflow marker
    expect(out.length).toBeLessThan(input.length);
  });

  it("find groups paths by parent dir, shows basenames (Rust format)", () => {
    const input = makeFindOutput();
    const out = find(input);
    expect(out).toContain("55 files in 3 dirs:");
    expect(out).toContain("./src/a/  (30)");
    expect(out).toContain("./src/b/  (20)");
    expect(out).toContain("./  (5)");
    expect(out.length).toBeLessThan(input.length);
  });

  it("dedupLog collapses consecutive duplicates", () => {
    const input = Array(20).fill("repeated log line A").join("\n") + "\nunique\n" + Array(10).fill("another dup").join("\n");
    const out = dedupLog(input);
    expect(out).toContain("repeated log line A");
    expect(out).toContain("duplicate lines");
    expect(out.length).toBeLessThan(input.length);
  });

  it("dedupLog keeps the tail past the old 2000-line cap (upstream has no cap)", () => {
    const input = Array.from({ length: 2500 }, (_, i) => `log line ${i}`).join("\n");
    const out = dedupLog(input);
    expect(out).toContain("log line 2499");
    expect(out).not.toContain("truncated at");
  });

  it("tree keeps every entry (upstream filter_tree_output has no cap)", () => {
    const input = Array.from({ length: 300 }, (_, i) => `├── file${i}.js`).join("\n");
    const out = tree(input);
    expect(out).toContain("file299.js");
    expect(out).not.toContain("more lines");
  });
});

describe("autoDetectFilter", () => {
  it("detects git diff", () => {
    expect(detectFilter("diff --git a/x b/x\n@@ -1 +1 @@\n+a").filterName).toBe("git-diff");
    expect(autoDetectFilter("diff --git a/x b/x\n@@ -1 +1 @@\n+a")).toBeNull();
  });
  it("detects git status", () => {
    expect(autoDetectFilter("On branch main\n  modified:   x.js\n").filterName).toBe("git-status");
  });
  it("detects grep", () => {
    expect(detectFilter("a.js:1:hello\nb.js:2:world\nc.js:3:foo").filterName).toBe("grep");
    expect(autoDetectFilter("a.js:1:hello\nb.js:2:world\nc.js:3:foo")).toBeNull();
  });
  it("detects find", () => {
    expect(autoDetectFilter("./a/b.js\n./a/c.js\n./a/d.js").filterName).toBe("find");
  });
  it("detects git log via commit header", () => {
    const input = [
      "commit abc1234def5678abc1234def5678abc1234def5",
      "Author: Dev One <dev1@example.com>",
      "Date:   Sun Jul 6 10:00:00 2026 +0700",
      "",
      "    Add auth middleware"
    ].join("\n");
    expect(detectFilter(input).filterName).toBe("git-log");
    expect(autoDetectFilter(input)).toBeNull();
  });
  it("falls back to dedupLog for generic text", () => {
    const txt = "line1\nline2\nline3\nline4\nline5\nline6\n";
    expect(autoDetectFilter(txt).filterName).toBe("dedup-log");
  });
});

describe("RTK filters (extras)", () => {
  it("ls: compact_ls strips perms/owner, keeps name + size", () => {
    const input = [
      "total 48",
      "drwxr-xr-x  2 user staff   64 Jan  1 12:00 .",
      "drwxr-xr-x  2 user staff   64 Jan  1 12:00 ..",
      "drwxr-xr-x  2 user staff   64 Jan  1 12:00 src",
      "-rw-r--r--  1 user staff 1234 Jan  1 12:00 Cargo.toml",
      "-rw-r--r--  1 user staff 5678 Jan  1 12:00 README.md"
    ].join("\n");
    const out = ls(input);
    expect(out).toContain("src/");
    expect(out).toContain("Cargo.toml");
    expect(out).toContain("1.2K");
    expect(out).toContain("5.5K");
    expect(out).not.toContain("drwx");
    expect(out).toContain("Summary: 2 files, 1 dirs");
  });

  it("ls: noise dirs stay visible by name, contents skipped (upstream ls.rs)", () => {
    const input = [
      "total 8",
      "drwxr-xr-x  2 user staff 64 Jan  1 12:00 node_modules",
      "drwxr-xr-x  2 user staff 64 Jan  1 12:00 .git",
      "drwxr-xr-x  2 user staff 64 Jan  1 12:00 src",
      "-rw-r--r--  1 user staff 100 Jan  1 12:00 main.js"
    ].join("\n");
    const out = ls(input);
    expect(out).toContain("node_modules/");
    expect(out).toContain(".git/");
    expect(out).toContain("src/");
    expect(out).toContain("main.js");
  });

  it("tree: removes summary, keeps structure", () => {
    const input = ".\n├── src\n│   └── main.rs\n└── Cargo.toml\n\n2 directories, 3 files\n";
    const out = tree(input);
    expect(out).not.toContain("directories");
    expect(out).toContain("├──");
    expect(out).toContain("main.rs");
  });

  it("smartTruncate: keeps head+tail, drops middle", () => {
    const input = Array.from({ length: 400 }, (_, i) => `line ${i}`).join("\n");
    const out = smartTruncate(input);
    expect(out).toContain("line 0");
    expect(out).toContain("line 399");
    expect(out).toContain("lines truncated");
    expect(out.length).toBeLessThan(input.length);
  });

  it("smartTruncate: passes through small input", () => {
    const input = Array.from({ length: 10 }, (_, i) => `line ${i}`).join("\n");
    expect(smartTruncate(input)).toBe(input);
  });

  it("readNumbered: compacts very long line-numbered dump", () => {
    const lines = [];
    for (let i = 1; i <= 400; i++) lines.push(`  ${i}|content ${i}`);
    const input = lines.join("\n");
    const out = readNumbered(input);
    expect(out).toContain("1|content 1");
    expect(out).toContain("400|content 400");
    expect(out).toContain("lines truncated");
    expect(out.length).toBeLessThan(input.length);
  });

  it("searchList: groups Cursor Glob output by parent dir", () => {
    const paths = [];
    for (let i = 0; i < 30; i++) paths.push(`- src/a/f${i}.js`);
    for (let i = 0; i < 10; i++) paths.push(`- src/b/g${i}.js`);
    const input = [
      "Result of search in '/Users/x' (total 40 files):",
      ...paths
    ].join("\n");
    const out = searchList(input);
    expect(out).toContain("Result of search in");
    expect(out).toContain("40 files in 2 dirs:");
    expect(out).toContain("src/a/ (30):");
    expect(out).toContain("src/b/ (10):");
    expect(out).toMatch(/\+\d+/);
    expect(out.length).toBeLessThan(input.length);
  });
});

describe("autoDetectFilter (extras)", () => {
  it("detects tree via box-drawing glyphs", () => {
    expect(autoDetectFilter(".\n├── src\n│   └── main.rs\n└── Cargo.toml\n").filterName).toBe("tree");
  });
  it("detects ls via total + perms rows", () => {
    const input = [
      "total 48",
      "drwxr-xr-x  2 user staff   64 Jan  1 12:00 src",
      "-rw-r--r--  1 user staff 1234 Jan  1 12:00 main.js",
      "-rw-r--r--  1 user staff 5678 Jan  1 12:00 README.md"
    ].join("\n");
    expect(autoDetectFilter(input).filterName).toBe("ls");
  });
  it("detects Cursor search list", () => {
    const input = "Result of search in '/x' (total 3 files):\n- a/b.js\n- a/c.js\n- a/d.js";
    expect(autoDetectFilter(input).filterName).toBe("search-list");
  });
});

describe("safeApply", () => {
  it("returns input if filter throws", () => {
    const out = safeApply(() => { throw new Error("boom"); }, "hello");
    expect(out).toBe("hello");
  });
  it("returns input if filter returns non-string", () => {
    const out = safeApply(() => 42, "hello");
    expect(out).toBe("hello");
  });
});

describe("compressMessages (disabled)", () => {
  it("returns null when disabled", () => {
    const body = { messages: [{ role: "tool", tool_call_id: "x", content: makeLongDiff() }] };
    expect(compressMessages(body, false)).toBeNull();
  });
});

describe("compressMessages (enabled)", () => {
  it("compresses OpenAI tool message (string content)", () => {
    const big = makeBuildNoise();
    const body = { messages: [{ role: "tool", tool_call_id: "call_1", content: big }] };
    const stats = compressMessages(body, true);
    expect(stats.hits.length).toBeGreaterThan(0);
    expect(body.messages[0].content.length).toBeLessThan(big.length);
    expect(stats.bytesBefore).toBeGreaterThan(stats.bytesAfter);
  });

  it("compresses Claude string-form tool_result", () => {
    const big = makeBuildNoise();
    const body = {
      messages: [{
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_1", content: big }]
      }]
    };
    const stats = compressMessages(body, true);
    expect(stats.hits.length).toBeGreaterThan(0);
    expect(body.messages[0].content[0].content.length).toBeLessThan(big.length);
  });

  it("compresses Claude array-form tool_result text parts", () => {
    const big = makeBuildNoise();
    const body = {
      messages: [{
        role: "user",
        content: [{
          type: "tool_result",
          tool_use_id: "toolu_1",
          content: [{ type: "text", text: big }, { type: "text", text: "unchanged short" }]
        }]
      }]
    };
    const stats = compressMessages(body, true);
    expect(stats.hits.length).toBeGreaterThan(0);
    expect(body.messages[0].content[0].content[0].text.length).toBeLessThan(big.length);
    // short part unchanged
    expect(body.messages[0].content[0].content[1].text).toBe("unchanged short");
  });

  it("skips is_error tool_result", () => {
    const big = makeLongDiff();
    const body = {
      messages: [{
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_1", content: big, is_error: true }]
      }]
    };
    const stats = compressMessages(body, true);
    expect(stats.hits.length).toBe(0);
    expect(body.messages[0].content[0].content).toBe(big);
  });

  it("skips below MIN_COMPRESS_SIZE (<500 bytes)", () => {
    const small = "diff --git a/x b/x\n@@ -1 +1 @@\n+a";
    const body = { messages: [{ role: "tool", tool_call_id: "x", content: small }] };
    const stats = compressMessages(body, true);
    expect(stats.hits.length).toBe(0);
    expect(body.messages[0].content).toBe(small);
  });

  it("never produces empty content (R14 guard)", () => {
    const input = "a".repeat(1000);
    const body = { messages: [{ role: "tool", tool_call_id: "x", content: input }] };
    compressMessages(body, true);
    expect(body.messages[0].content.length).toBeGreaterThan(0);
  });

  it("skips when body has no messages", () => {
    expect(compressMessages({})).toBeNull();
    expect(compressMessages({ messages: null })).toBeNull();
  });

  it("handles mix of messages without crashing", () => {
    const body = {
      messages: [
        { role: "system", content: "you are" },
        { role: "user", content: "hi" },
        { role: "assistant", content: null, tool_calls: [{ id: "c1", function: { name: "x", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", content: makeBuildNoise() },
        { role: "user", content: [{ type: "text", text: "next" }] }
      ]
    };
    const stats = compressMessages(body, true);
    expect(stats).not.toBeNull();
    expect(stats.hits.length).toBeGreaterThan(0);
  });
});

describe("compressMessages lossy filters disabled", () => {
  const roundTrip = (text) => {
    const body = { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: text }] }] };
    const stats = compressMessages(body, true);
    return { stats, out: body.messages[0].content[0].content };
  };

  it("keeps the ERROR line of a timestamped log (was misdetected as grep)", () => {
    const log = Array.from({ length: 40 }, (_, i) => `2026-11-13 10:22:${String(i).padStart(2, "0")} INFO worker step ${i} ok`)
      .concat(["2026-11-13 10:23:59 ERROR database connection refused"]).join("\n");
    expect(roundTrip(log).out).toBe(log);
  });

  it("keeps the error message of a stack trace (was misdetected as grep)", () => {
    const trace = [
      "TypeError: Cannot read properties of undefined (reading 'id')",
      "    at getUser (/app/src/user.js:42:17)",
      "    at main (/app/src/index.js:10:3)",
      "padding ".repeat(80)
    ].join("\n");
    expect(roundTrip(trace).out).toBe(trace);
  });

  it("leaves real grep and git diff output untouched", () => {
    for (const text of [makeGrepOutput(), makeLongDiff()]) {
      const { stats, out } = roundTrip(text);
      expect(out).toBe(text);
      expect(stats.hits).toHaveLength(0);
    }
  });

  it("does not truncate the middle of long files", () => {
    const numbered = Array.from({ length: 400 }, (_, i) => `  ${i + 1}|const v${i} = ${i};`).join("\n");
    const blob = Array.from({ length: 400 }, (_, i) => `unique line ${i}`).join("\n");
    expect(roundTrip(numbered).out).toBe(numbered);
    expect(roundTrip(blob).out).toContain("unique line 200");
  });
});

describe("pytest filter (failure-preserving port)", () => {
  const longAssertion = `E       AssertionError: ${"expected a very long value ".repeat(10)}`;

  function makePytest() {
    return [
      "============================= test session starts =============================",
      "platform darwin -- Python 3.12.0, pytest-8.0.0",
      "collected 3 items",
      "",
      "tests/test_user.py ..F                                                   [100%]",
      "",
      "================================== FAILURES ===================================",
      "_____________________________ test_get_user_id _______________________________",
      "",
      "    def test_get_user_id():",
      ">       assert get_user_id() == 42",
      longAssertion,
      "",
      "tests/test_user.py:12: AssertionError",
      "=========================== short test summary info ===========================",
      "FAILED tests/test_user.py::test_get_user_id - AssertionError",
      "========================= 1 failed, 2 passed in 0.42s ========================="
    ].join("\n");
  }

  it("keeps the whole FAILURES section verbatim and uncapped", () => {
    const input = makePytest();
    const out = pytest(input);
    expect(out.startsWith("================================== FAILURES")).toBe(true);
    expect(out).not.toContain("test session starts");
    expect(out).toContain(longAssertion);
    expect(out).toContain("tests/test_user.py:12: AssertionError");
    expect(out).toContain("1 failed, 2 passed in 0.42s");
  });

  it("keeps an ERRORS (setup error) section and strips ANSI", () => {
    const input = [
      "=== test session starts ===",
      "collected 1 item",
      "",
      "============================ ERRORS ============================",
      "____________________ ERROR at setup of test_db ____________________",
      "\x1b[31mE   RuntimeError: no database\x1b[0m",
      "=========================== short test summary info ===========================",
      "ERROR tests/test_db.py::test_db - RuntimeError",
      "=============================== 1 error in 0.1s ==============================="
    ].join("\n");
    const out = pytest(input);
    expect(out.startsWith("============================ ERRORS")).toBe(true);
    expect(out).toContain("RuntimeError: no database");
    expect(out).not.toContain("\x1b");
    expect(out).toContain("1 error in 0.1s");
  });

  it("leaves all-pass output untouched", () => {
    const input = ["=== test session starts ===", "tests/a.py ..", "=== 2 passed in 0.1s ==="].join("\n");
    expect(pytest(input)).toBe(input);
  });

  it("is auto-detected and applied through compressMessages", () => {
    expect(autoDetectFilter(makePytest())).toBe(pytest);
    const body = { messages: [{ role: "tool", tool_call_id: "t1", content: makePytest() }] };
    const stats = compressMessages(body, true);
    expect(stats.hits[0].filter).toBe("pytest");
    expect(body.messages[0].content).toContain(longAssertion);
  });
});

describe("go test -json filter (failure-preserving port)", () => {
  const ev = (obj) => JSON.stringify(obj);
  const longExpected = `        expected: ${"x".repeat(180)}`;
  const longGot = `        got:      ${"y".repeat(180)}`;

  function makeGoJson() {
    return [
      ev({ Action: "start", Package: "example.com/proj" }),
      ev({ Action: "run", Package: "example.com/proj", Test: "TestOK" }),
      ev({ Action: "output", Package: "example.com/proj", Test: "TestOK", Output: "=== RUN   TestOK\n" }),
      ev({ Action: "output", Package: "example.com/proj", Test: "TestOK", Output: "--- PASS: TestOK (0.00s)\n" }),
      ev({ Action: "pass", Package: "example.com/proj", Test: "TestOK", Elapsed: 0 }),
      ev({ Action: "run", Package: "example.com/proj", Test: "TestFail" }),
      ev({ Action: "output", Package: "example.com/proj", Test: "TestFail", Output: "=== RUN   TestFail\n" }),
      ev({ Action: "output", Package: "example.com/proj", Test: "TestFail", Output: "    main_test.go:42: values differ\n" }),
      ev({ Action: "output", Package: "example.com/proj", Test: "TestFail", Output: `${longExpected}\n` }),
      ev({ Action: "output", Package: "example.com/proj", Test: "TestFail", Output: `${longGot}\n` }),
      ev({ Action: "output", Package: "example.com/proj", Test: "TestFail", Output: "--- FAIL: TestFail (0.00s)\n" }),
      ev({ Action: "fail", Package: "example.com/proj", Test: "TestFail", Elapsed: 0 }),
      ev({ Action: "fail", Package: "example.com/proj", Elapsed: 0.1 })
    ].join("\n");
  }

  it("keeps every failed-test output line verbatim (no 5-line cap, no truncation)", () => {
    const out = goTest(makeGoJson());
    expect(out).toContain("Go test: 1 passed, 1 failed in 1 packages");
    expect(out).toContain("main_test.go:42: values differ");
    expect(out).toContain(longExpected.trim());
    expect(out).toContain(longGot.trim());
    expect(out).toContain("--- FAIL: TestFail");
  });

  it("drops passing-test output but keeps the counts", () => {
    const out = goTest(makeGoJson());
    expect(out).not.toContain("--- PASS: TestOK");
  });

  it("returns non-JSON input untouched", () => {
    const input = "not a go test stream\n{\"Action\":\"pass\"}";
    expect(isGoTestJson(input)).toBe(false);
    expect(goTest(input)).toBe(input);
  });

  it("keeps build errors verbatim", () => {
    const input = [
      ev({ ImportPath: "example.com/proj", Action: "build-output", Output: "# example.com/proj\n" }),
      ev({ ImportPath: "example.com/proj", Action: "build-output", Output: "./main.go:4:2: undefined: missingThing\n" }),
      ev({ ImportPath: "example.com/proj", Action: "build-fail" }),
      ev({ Action: "start", Package: "example.com/proj" }),
      ev({ Action: "fail", Package: "example.com/proj", Elapsed: 0, FailedBuild: "example.com/proj" })
    ].join("\n");
    const out = goTest(input);
    expect(out).toContain("Go test: 0 passed, 1 failed");
    expect(out).toContain("./main.go:4:2: undefined: missingThing");
    expect(out).not.toContain("# example.com/proj");
  });

  it("keeps package-level failure output (panic/timeout)", () => {
    const input = [
      ev({ Action: "start", Package: "example.com/proj" }),
      ev({ Action: "output", Package: "example.com/proj", Output: "panic: runtime error: index out of range\n" }),
      ev({ Action: "fail", Package: "example.com/proj", Elapsed: 0 })
    ].join("\n");
    const out = goTest(input);
    expect(out).toContain("Go test: 0 passed, 1 failed");
    expect(out).toContain("panic: runtime error: index out of range");
    expect(out).toContain("[FAIL]");
  });

  it("counts skips and handles several packages", () => {
    const input = [
      ev({ Action: "pass", Package: "example.com/a", Test: "TestA", Elapsed: 0 }),
      ev({ Action: "skip", Package: "example.com/a", Test: "TestSkip" }),
      ev({ Action: "fail", Package: "example.com/b", Test: "TestB", Elapsed: 0 }),
      ev({ Action: "output", Package: "example.com/b", Test: "TestB", Output: "b_test.go:9: boom\n" })
    ].join("\n");
    const out = goTest(input);
    expect(out).toContain("Go test: 1 passed, 1 failed, 1 skipped in 2 packages");
    expect(out).toContain("b_test.go:9: boom");
  });

  it("keeps non-JSON residual lines and tolerates a BOM", () => {
    const input = "﻿" + ev({ Action: "start", Package: "example.com/proj" }) +
      "\ngo: downloading example.com/x\ngo: downloading done\n" +
      ev({ Action: "pass", Package: "example.com/proj", Test: "TestOK" });
    expect(isGoTestJson(input)).toBe(true);
    const out = goTest(input);
    expect(out).toContain("Go test: 1 passed, 0 failed");
    expect(out).toContain("go: downloading example.com/x");
  });

  it("keeps a stream with no test evidence untouched", () => {
    const input = ev({ Action: "start", Package: "example.com/proj" });
    expect(isGoTestJson(input)).toBe(true);
    expect(goTest(input)).toBe(input);
  });

  it("is auto-detected and applied through compressMessages", () => {
    expect(autoDetectFilter(makeGoJson())).toBe(goTest);
    const body = { messages: [{ role: "tool", tool_call_id: "t1", content: makeGoJson() }] };
    const stats = compressMessages(body, true);
    expect(stats.hits[0].filter).toBe("go-test");
    expect(body.messages[0].content).toContain(longExpected.trim());
  });
});

describe("normalize stage (upstream proxy normalize)", () => {
  function toolRoundTrip(toolName, text) {
    const body = {
      messages: [
        { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: toolName, arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", content: text }
      ]
    };
    return { stats: compressMessages(body, true), out: body.messages[1].content };
  }

  const padLines = Array.from({ length: 20 }, (_, i) => `unique output line ${i} with some padding text`).join("\n");

  it("strips ANSI CSI/OSC and trailing whitespace", () => {
    const input = `\x1b[32mGREEN\x1b[0m ok\x1b]0;title\x07   \n${padLines}`;
    const out = normalizeToolResult(input);
    expect(out).not.toContain("\x1b");
    expect(out).toContain("GREEN ok");
    expect(out.split("\n")[0]).toBe("GREEN ok");
  });

  it("keeps only the final segment of a \\r progress redraw", () => {
    const input = `progress 10%\rprogress 50%\rprogress 100%\n${padLines}`;
    expect(normalizeToolResult(input)).toContain("progress 100%");
    expect(normalizeToolResult(input)).not.toContain("progress 10%");
  });

  it("turns CRLF into LF and trims trailing blanks", () => {
    const input = `line one   \r\nline two\r\n${padLines}`;
    const out = normalizeToolResult(input);
    expect(out.startsWith("line one\nline two\n")).toBe(true);
    expect(out).not.toContain("\r");
  });

  it("leaves sub-floor text untouched", () => {
    const input = "\x1b[31mred\x1b[0m  ";
    expect(normalizeToolResult(input)).toBe(input);
  });

  it("never touches Read results (a later Edit may quote them)", () => {
    const input = `\x1b[32m${"x".repeat(600)}\x1b[0m`;
    const { out } = toolRoundTrip("Read", input);
    expect(out).toBe(input);
  });

  it("normalises known non-Read tool output", () => {
    const input = `\x1b[32m${padLines.replace(/\n/g, "\x1b[0m\n\x1b[32m")}\x1b[0m`;
    const { out } = toolRoundTrip("Bash", input);
    expect(out).not.toContain("\x1b");
  });

  it("does not normalise a tool result with no known tool name", () => {
    const input = `\x1b[32m${padLines}\x1b[0m`;
    const { out } = toolRoundTrip(undefined, input);
    expect(out).toBe(input);
  });
});

describe("formatRtkLog", () => {
  it("returns null when no hits", () => {
    expect(formatRtkLog({ bytesBefore: 0, bytesAfter: 0, hits: [] })).toBeNull();
  });
  it("formats savings line with percentage", () => {
    const line = formatRtkLog({ bytesBefore: 1000, bytesAfter: 400, hits: [{ filter: "git-diff" }] });
    expect(line).toContain("saved 600B");
    expect(line).toContain("60.0%");
    expect(line).toContain("git-diff");
  });
});
