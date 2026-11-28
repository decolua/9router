import { NextResponse } from "next/server";
import { pruneDeadProviderConnections } from "@/lib/db/repos/connectionsRepo.js";
import { recordSecurityEvent } from "@/lib/db/repos/securityLogRepo.js";

export const dynamic = "force-dynamic";
export const revalidate = 0;

const H = { "Cache-Control": "no-store" };

// Delete provider connections that are provably dead (failed test status,
// 401/402/403, or an error message that says the credential/quota is gone).
// Body: { includeWeb?: boolean, dryRun?: boolean }
export async function POST(request) {
  try {
    const body = await request.json().catch(() => ({}));
    const includeWeb = body?.includeWeb !== false;
    const dryRun = body?.dryRun === true;

    const { count, removed } = await pruneDeadProviderConnections({ includeWeb, dryRun });

    await recordSecurityEvent({
      type: "connections.prune_dead",
      severity: "info",
      path: "/api/providers/prune-dead",
      status: 200,
      detail: `${dryRun ? "dry-run " : ""}pruned ${count} connection(s)`,
    });

    return NextResponse.json(
      {
        success: true,
        message: dryRun
          ? `Would prune ${count} dead/exhausted connection(s)`
          : `Successfully pruned ${count} dead/exhausted connection(s)`,
        count,
        dryRun,
        removed: removed.map(({ id, name, provider, testStatus }) => ({ id, name, provider, testStatus })),
      },
      { headers: H }
    );
  } catch (error) {
    return NextResponse.json({ success: false, error: "Failed to prune dead connections", detail: error.message }, { status: 500, headers: H });
  }
}
