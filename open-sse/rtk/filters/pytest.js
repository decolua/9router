// pytest output filter: keep the whole FAILURES/ERRORS sections and the short
// failure summary, drop passing output and progress lines.
import { normalizeTestOutput, isReadOnlyResult } from "./testOutputUtils.js";

const RE_SECTION = /^={3,}\s*(FAILURES|ERRORS)\s*={3,}\s*$/;
const RE_SHORT = /^(FAILED|ERROR)\s+\S+/;
const RE_SUMMARY = /^={1,}\s*\d+\s+(?:failed|passed|error)/;
const RE_FAIL_MARKER = /^(_+\s+.*\s+_+)$/;

export function pytest(input) {
  if (isReadOnlyResult(input)) return input;
  const lines = normalizeTestOutput(input).split("\n");
  if (!lines.length) return input;

  const out = [];
  let inSection = false;
  let sawFailure = false;

  for (const line of lines) {
    const sec = line.match(RE_SECTION);
    if (sec) {
      inSection = sec[1] === "FAILURES" || sec[1] === "ERRORS";
      sawFailure = true;
      out.push(line);
      continue;
    }
    if (inSection) {
      if (/^-{3,}\s*\d+\s+passed/.test(line.trim()) || /^={3,}\s*\d+\s+passed/.test(line.trim())) {
        inSection = false;
        out.push(line);
        continue;
      }
      out.push(line);
      continue;
    }
    if (RE_SHORT.test(line) || RE_FAIL_MARKER.test(line) || RE_SUMMARY.test(line)) {
      sawFailure = true;
      out.push(line);
    }
  }

  if (!sawFailure) {
    const summary = lines.filter((l) => RE_SUMMARY.test(l)).slice(-1);
    return summary.length ? summary.join("\n") : "all tests passed";
  }
  return out.join("\n").trimEnd() || input;
}

pytest.filterName = "pytest";
