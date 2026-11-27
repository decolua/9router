import { NextResponse } from "next/server";
import fs from "fs";
import path from "path";

export const dynamic = "force-dynamic";

const OFFICIAL_URL = "https://raw.githubusercontent.com/decolua/9router/refs/heads/master/CHANGELOG.md";

// A standalone server runs from `.next/standalone`, so `cwd` holds the build-time
// copy of CHANGELOG.md rather than the live one tracked in git. Walk a few levels
// up to find the repo copy first, and only then fall back to the bundled snapshot.
const CHANGELOG_CANDIDATES = [
  process.cwd(),
  path.join(process.cwd(), "..", ".."),
  path.join(process.cwd(), "..", "..", ".."),
  path.join(process.cwd(), ".."),
];

function readLocalChangelog() {
  for (const dir of CHANGELOG_CANDIDATES) {
    try {
      const text = fs.readFileSync(path.join(dir, "CHANGELOG.md"), "utf8");
      if (text.trim()) return text;
    } catch {
      // Try the next level up; missing in bundled runtimes is not an error.
    }
  }
  return null;
}

async function fetchOfficialChangelog() {
  try {
    const res = await fetch(OFFICIAL_URL, { cache: "no-store", signal: AbortSignal.timeout(6000) });
    if (!res.ok) return null;
    const text = await res.text();
    return text.trim() ? text : null;
  } catch {
    return null;
  }
}

// GET /api/changelog - { official, custom } markdown, served from disk so the modal works offline.
export async function GET() {
  const custom = readLocalChangelog();
  const official = await fetchOfficialChangelog();

  if (!official && !custom) {
    return NextResponse.json({ ok: false, official: null, custom: null });
  }
  return NextResponse.json({ ok: true, official, custom });
}
