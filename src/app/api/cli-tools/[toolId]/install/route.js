import { NextResponse } from "next/server";
import { getSessionContext } from "@/lib/auth/dashboardPermissions";
import { getInstallStatus, startInstall, startUninstall, INSTALLABLE_CLIS } from "@/lib/cliTools/installCli";

export const dynamic = "force-dynamic";

// GET /api/cli-tools/[toolId]/install - on-demand CLI install status
export async function GET(_request, { params }) {
  const { toolId } = await params;
  if (!INSTALLABLE_CLIS[toolId]) {
    return NextResponse.json({ error: "not installable" }, { status: 404 });
  }
  return NextResponse.json(getInstallStatus(toolId) ?? { running: false });
}

// POST /api/cli-tools/[toolId]/install - kick off a runtime install
export async function POST(_request, { params }) {
  const { toolId } = await params;
  const ctx = await getSessionContext();
  if (!ctx?.session) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const result = startInstall(toolId);
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: 409 });
  }
  return NextResponse.json({ success: true, ...getInstallStatus(toolId) });
}

// DELETE /api/cli-tools/[toolId]/install - remove the on-demand CLI again
export async function DELETE(_request, { params }) {
  const { toolId } = await params;
  const ctx = await getSessionContext();
  if (!ctx?.session) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const result = startUninstall(toolId);
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: 409 });
  }
  return NextResponse.json({ success: true, ...getInstallStatus(toolId) });
}
