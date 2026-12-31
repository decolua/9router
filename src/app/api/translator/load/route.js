import { NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import { requireDashboardApiAccess } from "@/dashboardGuard";
import { DEBUG_FILES, redactDebugFile } from "../debugData.js";

export async function GET(request) {
  const denied = await requireDashboardApiAccess(request);
  if (denied) return denied;

  try {
    const { searchParams } = new URL(request.url);
    const file = searchParams.get("file");

    if (!file) {
      return NextResponse.json({ success: false, error: "File parameter required" }, { status: 400 });
    }

    if (!DEBUG_FILES.has(file)) {
      return NextResponse.json({ success: false, error: "Invalid file name" }, { status: 400 });
    }

    const logsDir = path.join(process.cwd(), "logs", "translator");
    const filePath = path.join(logsDir, file);

    // Check if file exists
    if (!fs.existsSync(filePath)) {
      return NextResponse.json({ success: false, error: "File not found" }, { status: 404 });
    }

    const content = redactDebugFile(file, fs.readFileSync(filePath, "utf-8"));
    return NextResponse.json({ success: true, content }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof SyntaxError) {
      return NextResponse.json({ success: false, error: "Invalid debug data" }, { status: 422 });
    }
    return NextResponse.json({ success: false, error: "Could not load debug file" }, { status: 500 });
  }
}
