import { NextResponse } from "next/server";
import { getUserPresetById, updateUserPreset, deleteUserPreset } from "@/lib/localDb";

export const dynamic = "force-dynamic";

// GET /api/combos/user-presets/[id]
export async function GET(request, { params }) {
  try {
    const { id } = await params;
    const preset = await getUserPresetById(id);
    if (!preset) {
      return NextResponse.json({ error: "Preset not found" }, { status: 404 });
    }
    return NextResponse.json({ preset });
  } catch (error) {
    console.log("Error fetching user preset:", error);
    return NextResponse.json({ error: "Failed to fetch preset" }, { status: 500 });
  }
}

// PUT /api/combos/user-presets/[id]
export async function PUT(request, { params }) {
  try {
    const { id } = await params;
    const body = await request.json().catch(() => ({}));
    const updated = await updateUserPreset(id, body);
    if (!updated) {
      return NextResponse.json({ error: "Preset not found" }, { status: 404 });
    }
    return NextResponse.json({ success: true, preset: updated });
  } catch (error) {
    console.log("Error updating user preset:", error);
    return NextResponse.json({ error: error.message || "Failed to update preset" }, { status: 500 });
  }
}

// DELETE /api/combos/user-presets/[id]
export async function DELETE(request, { params }) {
  try {
    const { id } = await params;
    const deleted = await deleteUserPreset(id);
    if (!deleted) {
      return NextResponse.json({ error: "Preset not found" }, { status: 404 });
    }
    return NextResponse.json({ success: true });
  } catch (error) {
    console.log("Error deleting user preset:", error);
    return NextResponse.json({ error: "Failed to delete preset" }, { status: 500 });
  }
}
