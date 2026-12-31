import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { clearDashboardAuthCookie } from "@/lib/auth/dashboardSession";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

export async function POST() {
  const cookieStore = await cookies();
  try {
    await clearDashboardAuthCookie(cookieStore);
  } catch {
    return NextResponse.json({ error: "Unable to sign out. Please retry." }, { status: 503, headers: NO_STORE_HEADERS });
  }
  cookieStore.delete("oidc_state");
  cookieStore.delete("oidc_nonce");
  cookieStore.delete("oidc_code_verifier");
  return NextResponse.json({ success: true }, { headers: NO_STORE_HEADERS });
}
