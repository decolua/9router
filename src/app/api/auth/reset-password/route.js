import { NextResponse } from "next/server";
import { updateSettings } from "@/lib/localDb";
import { canAccessLocalOnlyRoute } from "@/dashboardGuard";

// Reset dashboard password to default by clearing the stored hash.
export async function POST(request) {
  try {
    if (!(await canAccessLocalOnlyRoute(request))) {
      return NextResponse.json({ error: "Local only: CLI token required" }, { status: 403 });
    }
    await updateSettings({ password: null });
    return NextResponse.json({ success: true });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
