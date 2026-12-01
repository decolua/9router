import { NextResponse } from "next/server";
import { getQrLoginStore } from "@/lib/doubao/qrLogin";
import { doubaoErrorPayload, toPublicSession } from "@/lib/doubao/connection";

export const dynamic = "force-dynamic";

export async function POST() {
  try {
    const state = await getQrLoginStore().create();
    return NextResponse.json({ success: true, ...toPublicSession(state) });
  } catch (error) {
    const { status, body } = doubaoErrorPayload(error);
    return NextResponse.json(body, { status });
  }
}
