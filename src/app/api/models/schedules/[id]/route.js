import { NextResponse } from "next/server";
import { updateModelSchedule, deleteModelSchedule } from "@/lib/db/repos/modelScheduleRepo.js";

export const dynamic = "force-dynamic";

// PUT /api/models/schedules/[id]?providerAlias=xxx  body: 部分字段（modelIds/days/start/end/enabled/note）
export async function PUT(request, { params }) {
  try {
    const { id } = await params;
    const { searchParams } = new URL(request.url);
    const providerAlias = searchParams.get("providerAlias");
    if (!providerAlias) {
      return NextResponse.json({ error: "providerAlias required" }, { status: 400 });
    }
    const patch = await request.json();
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      return NextResponse.json({ error: "Invalid patch body" }, { status: 400 });
    }
    const rule = await updateModelSchedule(providerAlias, id, patch);
    if (!rule) return NextResponse.json({ error: "Schedule not found" }, { status: 404 });
    return NextResponse.json({ success: true, rule });
  } catch (error) {
    console.log("Error updating model schedule:", error);
    return NextResponse.json({ error: "Failed to update model schedule" }, { status: 500 });
  }
}

// DELETE /api/models/schedules/[id]?providerAlias=xxx
export async function DELETE(request, { params }) {
  try {
    const { id } = await params;
    const { searchParams } = new URL(request.url);
    const providerAlias = searchParams.get("providerAlias");
    if (!providerAlias) {
      return NextResponse.json({ error: "providerAlias required" }, { status: 400 });
    }
    const ok = await deleteModelSchedule(providerAlias, id);
    if (!ok) return NextResponse.json({ error: "Schedule not found" }, { status: 404 });
    return NextResponse.json({ success: true });
  } catch (error) {
    console.log("Error deleting model schedule:", error);
    return NextResponse.json({ error: "Failed to delete model schedule" }, { status: 500 });
  }
}
