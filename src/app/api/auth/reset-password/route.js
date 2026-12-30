import { NextResponse } from "next/server";
import { updateSettings } from "@/lib/localDb";
import { isLocalRequest } from "@/dashboardGuard";
import { hasValidCliToken, isDashboardRequestAuthorized } from "@/lib/auth/dashboardSession";

// Reset dashboard password to default by clearing the stored hash.
// Local-only (enforced by dashboardGuard and repeated here for defense-in-depth). Never returns the default literal.
export async function POST(request) {
  try {
    const isCli = await hasValidCliToken(request);
    if (!isCli && !(isLocalRequest(request) && await isDashboardRequestAuthorized(request))) {
      return NextResponse.json({ error: "Local only: CLI token required" }, { status: 403 });
    }
    await updateSettings({ password: null });
    return NextResponse.json({ success: true });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
