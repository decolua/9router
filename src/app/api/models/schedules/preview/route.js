import { NextResponse } from "next/server";
import { getScheduledDisabledModels, getActiveScheduleRules } from "@/lib/modelSchedule.js";

export const dynamic = "force-dynamic";

// GET /api/models/schedules/preview?providerAlias=xxx
// 返回当前时刻生效的禁用模型集合（供 UI 展示与排障）
export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const providerAlias = searchParams.get("providerAlias");
    const now = new Date();
    const [disabled, rules] = await Promise.all([
      getScheduledDisabledModels(now),
      getActiveScheduleRules(now),
    ]);
    return NextResponse.json({
      now: now.toISOString(),
      disabled: providerAlias ? { [providerAlias]: disabled[providerAlias] || [] } : disabled,
      activeRules: providerAlias
        ? rules.filter((r) => r.providerAlias === providerAlias)
        : rules,
    });
  } catch (error) {
    console.log("Error previewing model schedules:", error);
    return NextResponse.json({ error: "Failed to preview model schedules" }, { status: 500 });
  }
}
