// Shared normalization for test-output filters.
// Strips ANSI SGR and OSC sequences, collapses carriage-return redraws, and
// trims trailing blanks without touching the failure lines themselves.
const RE_ANSI = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\))/g;

export function normalizeTestOutput(text) {
  return String(text || "")
    .replace(RE_ANSI, "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => {
      const parts = line.split("\r");
      return parts[parts.length - 1];
    })
    .join("\n")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd();
}

// Tool results that must stay byte-identical so a later Edit still matches
// what is on disk. Detected conservatively: numbered file dumps and explicit
// Read/read_file/view tool-result wrappers.
const RE_READ_RESULT = /^\s*\d+\|/m;
const RE_TOOL_WRAPPER = /<(?:read_file|view|Read)\b|^\s*(?:Read|read_file|view)\s+result\b/im;

export function isReadOnlyResult(text) {
  return RE_READ_RESULT.test(text) || RE_TOOL_WRAPPER.test(text);
}
