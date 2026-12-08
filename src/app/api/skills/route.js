import { NextResponse } from "next/server";
import { listSkills, addSkill, skillMapByModel } from "@/lib/skillsStore.js";

export const dynamic = "force-dynamic";

function toRawUrl(url) {
  const u = String(url || "").trim();
  if (!u) return "";
  const gh = u.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/);
  if (gh) return `https://raw.githubusercontent.com/${gh[1]}/${gh[2]}/${gh[3]}/${gh[4]}`;
  if (/^https?:\/\//.test(u)) return u;
  return "";
}

export async function GET() {
  const [skills, byModel] = await Promise.all([listSkills(), skillMapByModel()]);
  return NextResponse.json({ skills, byModel });
}

export async function POST(req) {
  let body = {};
  try { body = await req.json(); } catch { /* empty */ }
  const name = String(body.name || "").trim();
  let content = String(body.content || "");
  const sourceUrl = String(body.sourceUrl || "").trim();

  if (!name) return NextResponse.json({ error: "Skill name is required" }, { status: 400 });

  if (!content && sourceUrl) {
    const raw = toRawUrl(sourceUrl);
    if (!raw) return NextResponse.json({ error: "Only https links to a raw file or GitHub blob are supported" }, { status: 400 });
    try {
      const res = await fetch(raw, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) return NextResponse.json({ error: `Fetch failed (${res.status})` }, { status: 400 });
      content = (await res.text()).slice(0, 200_000);
    } catch {
      return NextResponse.json({ error: "Could not fetch that link" }, { status: 400 });
    }
  }

  if (!content.trim()) return NextResponse.json({ error: "Skill content is required" }, { status: 400 });

  const skill = await addSkill({
    name,
    content,
    models: Array.isArray(body.models) ? body.models : [],
    sourceType: body.sourceType || (sourceUrl ? "github" : "text"),
    sourceUrl,
  });
  return NextResponse.json({ skill }, { status: 201 });
}
