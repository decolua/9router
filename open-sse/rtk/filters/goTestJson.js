// `go test -json` filter: keep failures verbatim (every output frame belonging
// to a failed test or package, plus build errors), drop passing test output.
import { normalizeTestOutput, isReadOnlyResult } from "./testOutputUtils.js";

export function goTestJson(input) {
  if (isReadOnlyResult(input)) return input;
  const lines = normalizeTestOutput(input).split("\n");
  const events = [];
  for (const line of lines) {
    if (!line.trim().startsWith("{")) continue;
    try {
      const ev = JSON.parse(line);
      if (ev && typeof ev.Action === "string") events.push(ev);
    } catch {
      // Non-JSON lines (e.g. build output from `go test` without -json) stay in
      // the raw input when we cannot parse any structured events.
    }
  }
  if (!events.length) return input;

  const failedTests = new Set();
  const failedPackages = new Set();
  for (const ev of events) {
    if (ev.Action === "fail") {
      if (ev.Test) failedTests.add(`${ev.Package || ""}\0${ev.Test}`);
      else if (ev.Package) failedPackages.add(ev.Package);
    }
  }
  const hasFailure = failedTests.size > 0 || failedPackages.size > 0;

  const kept = [];
  let activeTest = null;
  for (const ev of events) {
    const testKey = `${ev.Package || ""}\0${ev.Test || ""}`;
    if (ev.Action === "output" && typeof ev.Output === "string") {
      const belongs =
        (ev.Test && failedTests.has(testKey)) ||
        (!ev.Test && ev.Package && failedPackages.has(ev.Package)) ||
        (!ev.Test && !ev.Package && /^# |^FAIL|cannot|undefined|syntax error|\[build failed\]/i.test(ev.Output));
      if (belongs) kept.push(ev.Output.replace(/\n$/, ""));
      continue;
    }
    if (ev.Action === "fail" && (!ev.Test || failedTests.has(testKey))) {
      kept.push(`FAIL\t${ev.Package || ""}${ev.Test ? `::${ev.Test}` : ""}`);
      activeTest = null;
    }
    if (ev.Action === "skip" && ev.Test && failedTests.has(testKey)) activeTest = ev.Test;
  }
  if (!hasFailure) return "all tests passed";
  return kept.join("\n").trimEnd() || input;
}

goTestJson.filterName = "go-test-json";
