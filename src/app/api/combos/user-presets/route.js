import { NextResponse } from "next/server";
import { getUserPresets, createUserPreset, importUserPresets } from "@/lib/localDb";

export const dynamic = "force-dynamic";

// GET /api/combos/user-presets — List all user presets
export async function GET() {
  try {
    const presets = await getUserPresets();
    return NextResponse.json({ presets });
  } catch (error) {
    console.log("Error fetching combo user presets:", error);
    return NextResponse.json({ error: "Failed to fetch presets" }, { status: 500 });
  }
}

// POST /api/combos/user-presets — Create a preset OR bulk import
export async function POST(request) {
  try {
    const body = await request.json().catch(() => ({}));

    // Handle bulk import
    if (body.import === true || Array.isArray(body.presets)) {
      const presetsList = Array.isArray(body.presets) ? body.presets : [];
      if (presetsList.length === 0) {
        return NextResponse.json({ error: "No presets provided to import" }, { status: 400 });
      }
      const result = await importUserPresets(presetsList, { overwrite: Boolean(body.overwrite) });
      return NextResponse.json({
        success: true,
        ...result,
      });
    }

    // Handle single preset creation
    const { name, models, description } = body;
    if (!name || typeof name !== "string" || !name.trim()) {
      return NextResponse.json({ error: "Preset name is required" }, { status: 400 });
    }

    const preset = await createUserPreset({
      name: name.trim(),
      models: Array.isArray(models) ? models : [],
      description: typeof description === "string" ? description : "",
    });

    return NextResponse.json({ success: true, preset }, { status: 201 });
  } catch (error) {
    console.log("Error creating/importing combo user preset:", error);
    return NextResponse.json({ error: error.message || "Failed to save preset" }, { status: 500 });
  }
}
