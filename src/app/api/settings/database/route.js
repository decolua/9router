import { NextResponse } from "next/server";
import { exportDb, getSettings, importDb } from "@/lib/localDb";
import { applyOutboundProxyEnv } from "@/lib/network/outboundProxy";
import { verifyDashboardPassword } from "@/lib/auth/dashboardSession";
import { extractApiKey, isValidApiKey } from "@/sse/services/auth";

const CLI_TOKEN_HEADER = "x-9r-cli-token";
const PASSWORD_HEADER = "x-9r-password";

// CLI token requests are already trusted (local machine); skip password re-auth.
function isCliRequest(request) {
  return Boolean(request.headers.get(CLI_TOKEN_HEADER));
}

// Authorize a database export/import request.
// Order of accepted credentials (any one valid → authorized):
//   1. CLI token header (local machine trust, no extra check)
//   2. API key (Bearer / x-api-key) — only when requireApiKey is enabled
//   3. Dashboard password (GET: x-9r-password header; POST: body.password)
// Keeps the legacy CLI-token + password paths intact.
async function isAuthorized(request, bodyPassword) {
  if (isCliRequest(request)) return true;

  const settings = await getSettings();
  const apiKey = extractApiKey(request);
  if (settings.requireApiKey !== false && apiKey && (await isValidApiKey(apiKey))) {
    return true;
  }

  const password = bodyPassword ?? request.headers.get(PASSWORD_HEADER);
  return await verifyDashboardPassword(password);
}

export async function GET(request) {
  try {
    if (!(await isAuthorized(request))) {
      return NextResponse.json({ error: "Invalid password" }, { status: 401 });
    }
    const payload = await exportDb();
    return NextResponse.json(payload);
  } catch (error) {
    console.log("Error exporting database:", error);
    return NextResponse.json({ error: "Failed to export database" }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const body = await request.json();
    const { password, ...payload } = body;
    if (!(await isAuthorized(request, password))) {
      return NextResponse.json({ error: "Invalid password" }, { status: 401 });
    }
    await importDb(payload);

    // Ensure proxy settings take effect immediately after a DB import.
    try {
      const settings = await getSettings();
      applyOutboundProxyEnv(settings);
    } catch (err) {
      console.warn("[Settings][DatabaseImport] Failed to re-apply outbound proxy env:", err);
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    console.log("Error importing database:", error);
    return NextResponse.json(
      { error: error?.message || "Failed to import database" },
      { status: 400 }
    );
  }
}
