// Port of git::format_status_output (rtk/src/cmds/git/git.rs:619-730)
// Output format:
//   * <branch>
//   + Staged: N files
//      path1
//      ... +K more
//   ~ Modified: N files
//   ? Untracked: N files
//   conflicts: N files
//   clean — nothing to commit
export function gitStatus(input) {
  const lines = input.split("\n");
  if (lines.length === 0 || (lines.length === 1 && !lines[0].trim())) {
    return "Clean working tree";
  }

  let branch = "";
  const stagedFiles = [];
  const modifiedFiles = [];
  const untrackedFiles = [];
  const conflictFiles = [];
  let staged = 0;
  let modified = 0;
  let untracked = 0;
  let conflicts = 0;
  let inUntrackedSection = false;

  for (const raw of lines) {
    if (!raw.trim()) { inUntrackedSection = false; continue; }

    // Long-form branch detection (LLM usually sends this, not porcelain)
    const longBranch = raw.match(/^On branch (\S+)/);
    if (longBranch) { branch = longBranch[1]; continue; }

    // Porcelain branch header: "## main...origin/main"
    if (raw.startsWith("##")) { branch = raw.replace(/^##\s*/, ""); continue; }

    // Long form groups untracked paths under this header, one bare path per line
    if (/^Untracked files:/.test(raw)) { inUntrackedSection = true; continue; }
    if (inUntrackedSection) {
      const path = raw.trim();
      if (!path.startsWith("(")) {
        untracked++;
        untrackedFiles.push(path);
      }
      continue;
    }

    // Porcelain status (2 chars + space + path)
    if (raw.length >= 3 && /^[ MADRCU?!][ MADRCU?!] /.test(raw)) {
      const x = raw[0];
      const y = raw[1];
      const file = raw.slice(3);

      if (raw.slice(0, 2) === "??") {
        untracked++;
        untrackedFiles.push(file);
        continue;
      }

      if ("MADRC".includes(x)) {
        staged++;
        stagedFiles.push(file);
      } else if (x === "U") {
        conflicts++;
        conflictFiles.push(file);
      }

      if (y === "M" || y === "D") {
        modified++;
        modifiedFiles.push(file);
      }
      continue;
    }

    // Long form fallback ("modified:   path", "new file:   path", ...)
    const longMatch = raw.match(/^\s*(modified|new file|deleted|renamed|both modified):\s+(.+)$/);
    if (longMatch) {
      const kind = longMatch[1];
      const path = longMatch[2].trim();
      if (kind === "both modified") { conflicts++; conflictFiles.push(path); }
      else if (kind === "modified" || kind === "deleted") { modified++; modifiedFiles.push(path); }
      else if (kind === "new file" || kind === "renamed") { staged++; stagedFiles.push(path); }
      continue;
    }

    // "Untracked files:" section — gather bare paths after this marker
    // Handled implicitly: plain paths without markers are skipped (safer).
  }

  // Nothing parsed as a status line, no branch, and no explicit "clean"
  // marker → this was not git-status output. Return the input untouched
  // instead of fabricating "clean — nothing to commit". (#5957)
  const hasCleanMarker = /nothing to commit/i.test(input);
  if (staged === 0 && modified === 0 && untracked === 0 && conflicts === 0 && !branch && !hasCleanMarker) {
    return input;
  }

  let out = "";
  if (branch) out += `* ${branch}\n`;

  if (staged > 0) {
    out += `+ Staged: ${staged} files\n`;
    for (const f of stagedFiles) out += `   ${f}\n`;
  }

  if (modified > 0) {
    out += `~ Modified: ${modified} files\n`;
    for (const f of modifiedFiles) out += `   ${f}\n`;
  }

  if (untracked > 0) {
    out += `? Untracked: ${untracked} files\n`;
    for (const f of untrackedFiles) out += `   ${f}\n`;
  }

  if (conflicts > 0) {
    out += `conflicts: ${conflicts} files\n`;
    for (const f of conflictFiles) out += `   ${f}\n`;
  }

  if (staged === 0 && modified === 0 && untracked === 0 && conflicts === 0) {
    out += "clean — nothing to commit\n";
  }

  return out.replace(/\n+$/, "");
}

gitStatus.filterName = "git-status";
