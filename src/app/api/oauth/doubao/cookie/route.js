import { NextResponse } from "next/server";
import { createDoubaoDeviceParams, validateDoubaoCookie } from "@/lib/doubao/qrLogin";
import { createDoubaoConnection, doubaoErrorPayload } from "@/lib/doubao/connection";
import { doubaoDebug, doubaoError } from "open-sse/utils/doubaoDebug.js";

export const dynamic = "force-dynamic";

export async function POST(request) {
  try {
    const body = await request.json().catch(() => ({}));
    doubaoDebug("cookie.import.start", { nameProvided: Boolean(body?.name) });
    const cookie = validateDoubaoCookie(body?.cookie);
    const device = createDoubaoDeviceParams();
    const connection = await createDoubaoConnection({ cookie, device }, body?.name || "豆包账号");
    doubaoDebug("cookie.import.ok", { connectionId: connection?.id });
    return NextResponse.json({ success: true, connection });
  } catch (error) {
    doubaoError("cookie.import.fail", error);
    const { status, body } = doubaoErrorPayload(error);
    return NextResponse.json(body, { status });
  }
}
