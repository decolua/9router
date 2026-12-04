#!/usr/bin/env node
/**
 * Merge changelog sections that share the same release date.
 *
 * The generator owns "today" and freezes older blocks, so a day that shipped in
 * several commits ends up as several `# <date>` blocks. This script folds those
 * blocks into one per date, dedupes identical bullets and details, and keeps the
 * file newest-first. Output is idempotent: a second run is byte-identical.
 *
 *   node scripts/mergeChangelogSections.mjs            # rewrite CHANGELOG.md
 *   node scripts/mergeChangelogSections.mjs --dry-run  # print summary only
 *   node scripts/mergeChangelogSections.mjs --check    # exit 1 when work is pending
 */
import { readFileSync, writeFileSync } from "node:fs";
import { headingDate } from "./changelogCore.mjs";

// Same display order the generator uses; kept local because that constant is
// not part of changelogCore's export surface.
const SECTION_ORDER = ["Features", "Fixes", "Improvements", "Security", "Docs", "Internal"];

const CHANGELOG = "CHANGELOG.md";
const argv = new Set(process.argv.slice(2));
const dryRun = argv.has("--dry-run");
const check = argv.has("--check");

/** "## Fixes\n- a\n  - sub\n- b" -> { section, bullets: [{ text, details }] } */
function parseBody(body) {
  const sections = new Map();
  let section = "Internal";
  for (const line of String(body).split("\n")) {
    const head = line.match(/^##\s+(.+?)\s*$/);
    if (head) {
      section = head[1];
      if (!sections.has(section)) sections.set(section, []);
      continue;
    }
    if (/^\s*[-*]\s+/.test(line) && /^\s{2,}/.test(line)) {
      const bucket = sections.get(section) || [];
      const last = bucket[bucket.length - 1];
      if (last) last.details.push(line.trim().replace(/^(?:[-*]\s+)+/, ""));
      continue;
    }
    const bullet = line.match(/^[-*]\s+(.+)$/);
    if (!bullet) continue;
    if (!sections.has(section)) sections.set(section, []);
    sections.get(section).push({ text: bullet[1].trim(), details: [] });
  }
  return sections;
}

function load() {
  const md = readFileSync(CHANGELOG, "utf8");
  const blocks = md
    .split(/\n+---\n+/)
    .map((block) => block.trim())
    .filter(Boolean);
  const byDate = new Map();
  const blocksPerDate = new Map();
  const order = [];
  let loose = [];
  for (const block of blocks) {
    const first = block.split("\n")[0];
    if (!/^#/.test(first)) {
      loose.push(block);
      continue;
    }
    const date = headingDate(first.replace(/^#+\s*/, ""));
    if (!date) {
      loose.push(block);
      continue;
    }
    if (!byDate.has(date)) {
      byDate.set(date, new Map());
      order.push(date);
      blocksPerDate.set(date, 0);
    }
    blocksPerDate.set(date, blocksPerDate.get(date) + 1);
    const merged = byDate.get(date);
    for (const [section, bullets] of parseBody(block.split("\n").slice(1).join("\n"))) {
      if (!merged.has(section)) merged.set(section, []);
      merged.get(section).push(...bullets);
    }
  }
  return { byDate, order, loose, blocksPerDate };
}

function dedupe(bullets) {
  const seen = new Set();
  const out = [];
  for (const bullet of bullets) {
    const key = bullet.text.toLowerCase().replace(/\s+/g, " ");
    if (seen.has(key)) continue;
    seen.add(key);
    const details = [];
    const detailSeen = new Set();
    for (const detail of bullet.details) {
      const dKey = detail.replace(/^[-*]\s+/, "").toLowerCase().replace(/\s+/g, " ");
      if (detailSeen.has(dKey)) continue;
      detailSeen.add(dKey);
      details.push(detail);
    }
    out.push({ text: bullet.text, details });
  }
  return out;
}

function render(date, merged) {
  const names = [...merged.keys()].sort((a, b) => {
    const ia = SECTION_ORDER.indexOf(a);
    const ib = SECTION_ORDER.indexOf(b);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || a.localeCompare(b);
  });
  let total = 0;
  const parts = [];
  for (const name of names) {
    const bullets = dedupe(merged.get(name));
    if (!bullets.length) continue;
    total += bullets.length;
    const lines = [`## ${name}`];
    for (const bullet of bullets) {
      lines.push(`- ${bullet.text}`);
      for (const detail of bullet.details) lines.push(`  - ${detail}`);
    }
    parts.push(lines.join("\n"));
  }
  const label = ` · ${total} change${total === 1 ? "" : "s"}`;
  return `# ${date}${label}\n\n${parts.join("\n\n")}`;
}

const { byDate, order, loose, blocksPerDate } = load();
const before = [...blocksPerDate.values()].reduce((a, b) => a + b, 0);
const mergedBlocks = [...order]
  .sort((a, b) => (a < b ? 1 : a > b ? -1 : 0))
  .map((date) => render(date, byDate.get(date)));
const next = `${[...mergedBlocks, ...loose].join("\n\n---\n\n").trim()}\n`;
const existing = readFileSync(CHANGELOG, "utf8");
const dupes = before - order.length;

if (check) {
  if (next !== existing) {
    console.error("[changelog] sections are not merged; run: node scripts/mergeChangelogSections.mjs");
    process.exit(1);
  }
  process.exit(0);
}
if (dryRun) {
  const bulletCount = mergedBlocks.reduce((n, block) => n + (block.match(/^- /gm) || []).length, 0);
  console.log(`dates ${order.length}, duplicate blocks merged ${dupes}, bullets ${bulletCount}, bytes ${next.length} (was ${existing.length})`);
  process.exit(0);
}
if (next !== existing) writeFileSync(CHANGELOG, next);
console.log(`[changelog] merged ${dupes} duplicate day blocks into ${order.length} dated sections`);
