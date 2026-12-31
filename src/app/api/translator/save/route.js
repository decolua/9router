import { NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import { requireDashboardApiAccess } from "@/dashboardGuard";
import { DEBUG_FILES, redactDebugFile } from "../debugData.js";

export async function POST(request) {
  const denied = await requireDashboardApiAccess(request);
  if (denied) return denied;

  try {
    const { file, content } = await request.json();

    if (!file || typeof content !== "string") {
      return NextResponse.json({ success: false, error: "File and content required" }, { status: 400 });
    }

    if (!DEBUG_FILES.has(file)) {
      return NextResponse.json({ success: false, error: "Invalid file name" }, { status: 400 });
    }

    const safeContent = redactDebugFile(file, content);
    const logsDir = path.join(process.cwd(), "logs", "translator");
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(path.join(logsDir, file), safeContent, { encoding: "utf-8", mode: 0o600 });

    return NextResponse.json({ success: true });
  } catch (error) {
    if (error instanceof SyntaxError) {
      return NextResponse.json({ success: false, error: "Invalid debug data" }, { status: 400 });
    }
    return NextResponse.json({ success: false, error: "Could not save debug file" }, { status: 500 });
  }
}
