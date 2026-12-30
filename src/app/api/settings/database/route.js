import { NextResponse } from "next/server";
import { exportDb, getSettings, importDb } from "@/lib/localDb";
import { applyOutboundProxyEnv } from "@/lib/network/outboundProxy";
import {
  hasValidCliToken,
  hasValidDashboardSession,
  verifyDashboardPassword,
} from "@/lib/auth/dashboardSession";

const PASSWORD_HEADER = "x-9r-password";

export async function GET(request) {
  try {
    const isCli = await hasValidCliToken(request);
    if (!isCli) {
      if (!(await hasValidDashboardSession(request))) {
        return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
      }
      if (!(await verifyDashboardPassword(request.headers.get(PASSWORD_HEADER)))) {
        return NextResponse.json({ error: "Invalid password" }, { status: 401 });
      }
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
    const isCli = await hasValidCliToken(request);
    if (!isCli && !(await hasValidDashboardSession(request))) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const { password, ...payload } = await request.json();
    if (!isCli && !(await verifyDashboardPassword(password))) {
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
