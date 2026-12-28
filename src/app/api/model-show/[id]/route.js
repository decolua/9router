import { NextResponse } from "next/server";
import { updateModelShow, deleteModelShow } from "@/lib/db/repos/modelShowRepo.js";

export const dynamic = "force-dynamic";

export async function PATCH(request, { params }) {
  try {
    const { id } = await params;
    const patch = await request.json();
    const updated = await updateModelShow(id, {
      displayName: patch.displayName,
      category: patch.category,
      description: patch.description,
      isActive: patch.isActive,
      sortOrder: patch.sortOrder,
    });
    if (!updated) return NextResponse.json({ error: "Not found" }, { status: 404 });
    return NextResponse.json({ model: updated });
  } catch (e) {
    return NextResponse.json({ error: e.message }, { status: 400 });
  }
}

export async function DELETE(_request, { params }) {
  const { id } = await params;
  const ok = await deleteModelShow(id);
  if (!ok) return NextResponse.json({ error: "Not found" }, { status: 404 });
  return NextResponse.json({ success: true });
}
