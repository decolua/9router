import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

const MAX_FILES = 80;
const MAX_FILE_BYTES = 200_000;
const GH = "https://api.github.com";

function ghHeaders() {
  const h = { Accept: "application/vnd.github+json", "User-Agent": "9router-skill-studio" };
  if (process.env.GITHUB_TOKEN) h.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  return h;
}

function singleRaw(u) {
  const gh = u.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/);
  if (gh) return `https://raw.githubusercontent.com/${gh[1]}/${gh[2]}/${gh[3]}/${gh[4]}`;
  if (/^https?:\/\/raw\.githubusercontent\.com\//.test(u)) return u;
  return "";
}

function parseRepo(u) {
  const m = u.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?(?:\/tree\/(.+))?\/?$/);
  if (!m) return null;
  return { owner: m[1], repo: m[2], rest: m[3] || "" };
}

async function api(path) {
  const res = await fetch(`${GH}${path}`, { headers: ghHeaders(), signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw new Error(`GitHub API ${res.status}`);
  return res.json();
}

// /tree/<branch>/<dir> is ambiguous: branches may contain slashes.
async function resolveRef(owner, repo, rest, defaultBranch) {
  if (!rest) return { branch: defaultBranch, dir: "" };
  const parts = rest.split("/").filter(Boolean);
  for (let n = Math.min(parts.length, 3); n >= 1; n -= 1) {
    const branch = parts.slice(0, n).join("/");
    const dir = parts.slice(n).join("/");
    try {
      const tree = await api(`/repos/${owner}/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`);
      return { branch, dir, tree };
    } catch {
      /* try a shorter branch name */
    }
  }
  return { branch: defaultBranch, dir: "" };
}

function isSkillFile(path) {
  const base = path.split("/").pop() || "";
  return /^(skill|skills)\.md$/i.test(base);
}

function skillName(path, text) {
  const fm = text.match(/^---[\s\S]*?^name:\s*["']?([^"'\n]+)["']?\s*$/m);
  if (fm) return fm[1].trim();
  const parts = path.split("/");
  if (parts.length >= 2) {
    const parent = parts[parts.length - 2];
    if (parent && !/^skills?$/i.test(parent)) return parent;
  }
  return parts[parts.length - 1].replace(/\.md$/i, "");
}

export async function POST(req) {
  let body = {};
  try { body = await req.json(); } catch { /* empty */ }
  const url = String(body.sourceUrl || "").trim();

  // A blob or raw link loads one file, as before.
  const raw = singleRaw(url);
  if (raw) {
    try {
      const res = await fetch(raw, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) return NextResponse.json({ error: `Fetch failed (${res.status})` }, { status: 400 });
      const content = (await res.text()).slice(0, MAX_FILE_BYTES);
      return NextResponse.json({ content, skills: [] });
    } catch {
      return NextResponse.json({ error: "Could not fetch that link" }, { status: 400 });
    }
  }

  const parsed = parseRepo(url);
  if (!parsed) {
    return NextResponse.json({ error: "Paste a GitHub repository, tree or blob link" }, { status: 400 });
  }

  try {
    const meta = await api(`/repos/${parsed.owner}/${parsed.repo}`);
    const resolved = await resolveRef(parsed.owner, parsed.repo, parsed.rest, meta.default_branch);
    let tree = resolved.tree;
    if (!tree) {
      tree = await api(`/repos/${parsed.owner}/${parsed.repo}/git/trees/${encodeURIComponent(resolved.branch)}?recursive=1`);
    }

    const dir = resolved.dir ? `${resolved.dir.replace(/\/+$/, "")}/` : "";
    const paths = (tree.tree || [])
      .filter((n) => n.type === "blob" && n.path.startsWith(dir) && isSkillFile(n.path))
      .filter((n) => !/(^|\/)(node_modules|\.git)\//.test(n.path))
      .slice(0, MAX_FILES)
      .map((n) => n.path);

    if (!paths.length) {
      return NextResponse.json({ error: "No SKILL.md or skills.md files found in that repository" }, { status: 400 });
    }

    const skills = [];
    for (const path of paths) {
      const fileUrl = `https://raw.githubusercontent.com/${parsed.owner}/${parsed.repo}/${resolved.branch}/${path}`;
      try {
        const res = await fetch(fileUrl, { signal: AbortSignal.timeout(8000) });
        if (!res.ok) continue;
        const content = (await res.text()).slice(0, MAX_FILE_BYTES);
        if (!content.trim()) continue;
        skills.push({
          name: skillName(path, content),
          path,
          content,
          url: `https://github.com/${parsed.owner}/${parsed.repo}/blob/${resolved.branch}/${path}`,
        });
      } catch {
        /* skip a file that will not load */
      }
    }

    if (!skills.length) {
      return NextResponse.json({ error: "Found skill files but none could be read" }, { status: 400 });
    }

    return NextResponse.json({
      repo: `${parsed.owner}/${parsed.repo}`,
      branch: resolved.branch,
      dir: resolved.dir,
      skills,
    });
  } catch (err) {
    return NextResponse.json({ error: err?.message || "Could not read that repository" }, { status: 400 });
  }
}
