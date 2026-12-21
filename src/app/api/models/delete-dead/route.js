import { NextResponse } from "next/server";
import { getCustomModels, deleteCustomModel, getProviderNodes } from "@/models";
import REGISTRY from "open-sse/providers/registry/index.js";
import { buildKnownPrefixes, splitDeadCustomModels } from "@/shared/utils/deadModels";

export const dynamic = "force-dynamic";

// POST /api/models/delete-dead        -> dry run, returns the dead rows
// POST /api/models/delete-dead?apply=true -> deletes them, returns the count
export async function POST(request) {
  try {
    const { searchParams } = new URL(request.url);
    const apply = searchParams.get("apply") === "true";

    const [models, nodes] = await Promise.all([
      getCustomModels(),
      getProviderNodes(),
    ]);

    const known = buildKnownPrefixes(REGISTRY, nodes);
    const { dead } = splitDeadCustomModels(models, known);

    if (!apply) {
      return NextResponse.json({ count: dead.length, rows: dead });
    }

    await Promise.all(dead.map((m) => deleteCustomModel(m)));
    return NextResponse.json({ deleted: dead.length, rows: dead });
  } catch (error) {
    console.log("Error deleting dead custom models:", error);
    return NextResponse.json({ error: "Failed to delete dead models" }, { status: 500 });
  }
}
