import { NextResponse } from "next/server";
import {
  listPromptStatuses,
  checkPromptUpdate,
  installLatestPrompt,
  resetPromptToBundled,
} from "open-sse/rtk/promptStore.js";

export const dynamic = "force-dynamic";

const ALLOWED_KINDS = new Set(["caveman", "ponytail"]);

export async function GET() {
  try {
    return NextResponse.json({ prompts: listPromptStatuses() });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const body = await request.json().catch(() => ({}));
    const { action, kind } = body || {};
    if (!ALLOWED_KINDS.has(kind)) {
      return NextResponse.json({ error: "Invalid prompt kind" }, { status: 400 });
    }
    if (action === "check") {
      return NextResponse.json(await checkPromptUpdate(kind));
    }
    if (action === "install") {
      return NextResponse.json(await installLatestPrompt(kind));
    }
    if (action === "reset") {
      return NextResponse.json(resetPromptToBundled(kind));
    }
    return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 502 });
  }
}
