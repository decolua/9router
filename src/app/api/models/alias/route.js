import { NextResponse } from "next/server";
import { getModelAliases, setModelAlias, deleteModelAlias } from "@/models";
import { validateModelAlias } from "@/shared/utils/modelAlias";
import REGISTRY from "open-sse/providers/registry/index.js";

function reservedProviderPrefixes() {
  const prefixes = new Set();
  for (const entry of REGISTRY) {
    prefixes.add(entry.id);
    if (entry.alias) prefixes.add(entry.alias);
    for (const alias of entry.aliases || []) prefixes.add(alias);
  }
  return prefixes;
}

export const dynamic = "force-dynamic";

// GET /api/models/alias - Get all aliases
export async function GET() {
  try {
    const aliases = await getModelAliases();
    return NextResponse.json({ aliases });
  } catch (error) {
    console.log("Error fetching aliases:", error);
    return NextResponse.json({ error: "Failed to fetch aliases" }, { status: 500 });
  }
}

// PUT /api/models/alias - Set model alias
export async function PUT(request) {
  try {
    const body = await request.json();
    const parsed = validateModelAlias(body?.alias, body?.model, reservedProviderPrefixes());
    if (parsed.error) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }

    await setModelAlias(parsed.alias, parsed.model);

    return NextResponse.json({ success: true, model: parsed.model, alias: parsed.alias });
  } catch (error) {
    console.log("Error updating alias:", error);
    return NextResponse.json({ error: "Failed to update alias" }, { status: 500 });
  }
}

// DELETE /api/models/alias?alias=xxx - Delete alias
export async function DELETE(request) {
  try {
    const { searchParams } = new URL(request.url);
    const alias = searchParams.get("alias");

    if (!alias) {
      return NextResponse.json({ error: "Alias required" }, { status: 400 });
    }

    await deleteModelAlias(alias);

    return NextResponse.json({ success: true });
  } catch (error) {
    console.log("Error deleting alias:", error);
    return NextResponse.json({ error: "Failed to delete alias" }, { status: 500 });
  }
}
