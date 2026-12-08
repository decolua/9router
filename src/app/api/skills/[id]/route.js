import { NextResponse } from "next/server";
import { updateSkill, deleteSkill } from "@/lib/skillsStore.js";

export const dynamic = "force-dynamic";

export async function PATCH(req, { params }) {
  let body = {};
  try { body = await req.json(); } catch { /* empty */ }
  const patch = {};
  if (typeof body.name === "string") patch.name = body.name.trim();
  if (typeof body.content === "string") patch.content = body.content;
  if (Array.isArray(body.models)) patch.models = [...new Set(body.models.map((m) => String(m).trim()).filter(Boolean))];
  const skill = await updateSkill(params.id, patch);
  if (!skill) return NextResponse.json({ error: "Not found" }, { status: 404 });
  return NextResponse.json({ skill });
}

export async function DELETE(_req, { params }) {
  const ok = await deleteSkill(params.id);
  if (!ok) return NextResponse.json({ error: "Not found" }, { status: 404 });
  return NextResponse.json({ ok: true });
}
