import { NextResponse } from "next/server";
import { getSessionContext } from "@/lib/auth/dashboardPermissions";
import { getInstallStatus, startInstall, startUninstall, INSTALLABLE_CLIS } from "@/lib/cliTools/installCli";
import { findBinary } from "@/lib/wameta/sidecar.js";

export const dynamic = "force-dynamic";

// GET /api/wameta/sidecar-install - Meta AI sidecar download status.
// The pairing modal shows the Install button when the binary is missing.
export async function GET() {
  return NextResponse.json({
    ...(getInstallStatus("wametaai") ?? { running: false }),
    binaryFound: !!findBinary(),
    binaryPath: findBinary(),
  });
}

// POST /api/wameta/sidecar-install - download the sidecar binary on demand.
// Replaces the old baked-in Docker copy (see the wametaai-sidecar workflow).
export async function POST() {
  const ctx = await getSessionContext();
  if (!ctx?.session) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const result = startInstall("wametaai");
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: 409 });
  }
  return NextResponse.json({ success: true, ...getInstallStatus("wametaai") });
}

export const runtime = "nodejs";

// DELETE /api/wameta/sidecar-install - remove the downloaded sidecar binary
export async function DELETE() {
  const ctx = await getSessionContext();
  if (!ctx?.session) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const result = startUninstall("wametaai");
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: 409 });
  }
  return NextResponse.json({ success: true, ...getInstallStatus("wametaai") });
}
