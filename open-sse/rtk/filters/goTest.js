// go test -json: keep the summary and every output line of a failed test
// verbatim. Upstream keeps at most 5 lines per failure and truncates them;
// this port never truncates failure output.
const TEST_ACTIONS = new Set(["run", "pause", "cont", "pass", "bench", "fail", "output", "skip", "start", "build-output", "build-fail"]);

function parseEvent(line) {
  // test2json may prefix the first record with a UTF-8 BOM.
  const trimmed = line.trim().replace(/^﻿/, "");
  if (!trimmed.startsWith("{")) return null;
  try {
    const event = JSON.parse(trimmed);
    if (!event || typeof event !== "object" || typeof event.Action !== "string") return null;
    return event;
  } catch {
    return null;
  }
}

// Only a leading go test stream counts; JSON quoted inside other text does not.
export function isGoTestJson(text) {
  for (const raw of text.split("\n")) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("go: downloading ")) continue;

    const event = parseEvent(trimmed);
    if (!event || !TEST_ACTIONS.has(event.Action)) return false;
    if (event.Package || event.Test || event.Output !== undefined || event.Elapsed !== undefined) {
      return true;
    }
  }
  return false;
}

export function goTest(input) {
  if (!isGoTestJson(input)) return input;

  const packages = new Map();
  const buildByImport = new Map();
  const outputsByTest = new Map();
  const residual = [];

  const pkgFor = (name) => {
    const key = name || "unknown";
    if (!packages.has(key)) {
      packages.set(key, {
        pass: 0, fail: 0, skip: 0,
        failedTests: [],
        packageOutput: [],
        buildErrors: [],
        buildFailed: false,
        buildImport: null,
        packageFailed: false
      });
    }
    return packages.get(key);
  };

  for (const raw of input.split("\n")) {
    const event = parseEvent(raw);
    if (!event || !TEST_ACTIONS.has(event.Action)) {
      if (raw.trim()) residual.push(raw);
      continue;
    }

    if (event.Action === "build-output") {
      if (event.ImportPath && typeof event.Output === "string") {
        if (!buildByImport.has(event.ImportPath)) buildByImport.set(event.ImportPath, []);
        buildByImport.get(event.ImportPath).push(event.Output.trimEnd());
      }
      continue;
    }
    if (event.Action === "build-fail") continue;

    const pkg = pkgFor(event.Package);

    if (event.Action === "output") {
      if (typeof event.Output !== "string") continue;
      if (event.Test) {
        const key = `${event.Package || "unknown"}\0${event.Test}`;
        if (!outputsByTest.has(key)) outputsByTest.set(key, []);
        outputsByTest.get(key).push(event.Output.trimEnd());
      } else if (event.Output.trim()) {
        pkg.packageOutput.push(event.Output.trimEnd());
      }
      continue;
    }

    if (event.Action === "pass" && event.Test) { pkg.pass++; continue; }
    if (event.Action === "skip" && event.Test) { pkg.skip++; continue; }
    if (event.Action !== "fail") continue;

    if (event.Test) {
      pkg.fail++;
      pkg.failedTests.push(event.Test);
    } else if (event.FailedBuild) {
      pkg.buildFailed = true;
      pkg.buildImport = event.FailedBuild;
    } else {
      pkg.packageFailed = true;
    }
  }

  let totalPass = 0;
  let totalFail = 0;
  let totalSkip = 0;
  let totalBuildFail = 0;
  let totalPkgFail = 0;
  for (const pkg of packages.values()) {
    totalPass += pkg.pass;
    totalFail += pkg.fail;
    totalSkip += pkg.skip;
    if (pkg.buildFailed) {
      pkg.buildErrors = buildByImport.get(pkg.buildImport) || [];
      totalBuildFail++;
    }
    // A package-level fail after a test failure is just test2json's cascade.
    if (pkg.packageFailed && pkg.fail === 0 && !pkg.buildFailed) totalPkgFail++;
  }

  // Nothing to summarise: keep the stream untouched rather than replace it.
  if (totalPass === 0 && totalFail === 0 && totalBuildFail === 0 && totalPkgFail === 0) {
    return input;
  }

  const out = [];
  let header = `Go test: ${totalPass} passed, ${totalFail + totalBuildFail + totalPkgFail} failed`;
  if (totalSkip > 0) header += `, ${totalSkip} skipped`;
  out.push(`${header} in ${packages.size} packages`);

  for (const [name, pkg] of packages) {
    if (!pkg.packageFailed || pkg.fail > 0 || pkg.buildFailed) continue;
    out.push(`\n${compactPackage(name)} [FAIL]`);
    for (const line of pkg.packageOutput) out.push(`  ${line.trim()}`);
  }

  for (const [name, pkg] of packages) {
    if (!pkg.buildFailed) continue;
    out.push(`\n${compactPackage(name)} [build failed]`);
    for (const line of pkg.buildErrors) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith("#")) out.push(`  ${trimmed}`);
    }
  }

  for (const [name, pkg] of packages) {
    if (pkg.fail === 0) continue;
    out.push(`\n${compactPackage(name)} (${pkg.pass} passed, ${pkg.fail} failed)`);
    for (const test of pkg.failedTests) {
      out.push(`  [FAIL] ${test}`);
      for (const line of outputsByTest.get(`${name}\0${test}`) || []) {
        out.push(`     ${line.trim()}`);
      }
    }
  }

  const residualText = residual.join("\n").replace(/\n+$/, "");
  if (residualText.trim()) out.push(`\n${residualText}`);

  return out.join("\n").replace(/\n+$/, "");
}

function compactPackage(name) {
  if (!name) return "unknown";
  const pos = name.lastIndexOf("/");
  return pos === -1 ? name : name.slice(pos + 1);
}

goTest.filterName = "go-test";
