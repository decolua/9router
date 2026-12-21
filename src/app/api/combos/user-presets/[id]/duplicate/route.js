import { NextResponse } from "next/server";
import { duplicateUserPreset } from "@/lib/localDb";

export const dynamic = "force-dynamic";

// POST /api/combos/user-presets/[id]/duplicate
export async function POST(request, { params }) {
  try {
    const { id } = await params;
    const duplicated = await duplicateUserPreset(id);
    if (!duplicated) {
      return NextResponse.json({ error: "Preset not found" }, { status: 404 });
    }
    return NextResponse.json({ success: true, preset: duplicated }, { status: 201 });
  } catch (error) {
    console.log("Error duplicating user preset:", error);
    return NextResponse.json({ error: error.message || "Failed to duplicate preset" }, { status: 500 });
  }
}
