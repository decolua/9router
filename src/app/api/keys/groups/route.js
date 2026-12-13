// API key groups registry — DB-backed (kv scope "apiKeyGroups") so database
// backups/imports carry groups and membership consistently. Previously the
// group names lived only in the browser's localStorage, which is why an
// export/import round trip kept the groups but dropped their members.
import { NextResponse } from "next/server";
import { makeKv } from "@/lib/db/helpers/kvStore.js";
import { getSessionContext } from "@/lib/auth/dashboardPermissions";

export const dynamic = "force-dynamic";

const groupsKv = makeKv("apiKeyGroups");
const GROUP_KEY = "groups";

function sanitize(list) {
  if (!Array.isArray(list)) return null;
  return [...new Set(list.map((g) => String(g ?? "").trim()).filter(Boolean))].sort();
}

// GET /api/keys/groups - group names registry (any authenticated session)
export async function GET() {
  try {
    const ctx = await getSessionContext();
    if (!ctx.session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const all = await groupsKv.getAll();
    const groups = Array.isArray(all[GROUP_KEY]) ? all[GROUP_KEY] : [];
    return NextResponse.json({ groups });
  } catch (err) {
    return NextResponse.json({ error: err?.message || "Failed to load groups" }, { status: 500 });
  }
}

// PUT /api/keys/groups - replace the registry. Full dashboard sessions only:
// an API-key session must not be able to rewrite the grouping of its peers.
export async function PUT(request) {
  try {
    const ctx = await getSessionContext();
    if (!ctx.session || ctx.session.role === "apikey") {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const body = await request.json().catch(() => null);
    const clean = sanitize(body?.groups);
    if (clean === null) {
      return NextResponse.json({ error: "groups must be an array of strings" }, { status: 400 });
    }
    await groupsKv.set(GROUP_KEY, clean);
    return NextResponse.json({ groups: clean });
  } catch (err) {
    return NextResponse.json({ error: err?.message || "Failed to save groups" }, { status: 500 });
  }
}
