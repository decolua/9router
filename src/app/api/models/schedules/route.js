import { NextResponse } from "next/server";
import {
  getModelSchedules,
  getModelSchedulesByProvider,
  createModelSchedule,
  replaceModelSchedules,
} from "@/lib/db/repos/modelScheduleRepo.js";
import { getScheduledDisabledModels } from "@/lib/modelSchedule.js";

export const dynamic = "force-dynamic";

// GET /api/models/schedules?providerAlias=xxx
export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const providerAlias = searchParams.get("providerAlias");
    if (providerAlias) {
      return NextResponse.json({ rules: await getModelSchedulesByProvider(providerAlias) });
    }
    return NextResponse.json({ schedules: await getModelSchedules() });
  } catch (error) {
    console.log("Error fetching model schedules:", error);
    return NextResponse.json({ error: "Failed to fetch model schedules" }, { status: 500 });
  }
}

// POST /api/models/schedules
// body: { providerAlias, modelIds, days, start, end, enabled?, note? }
// 或批量替换：{ providerAlias, replace: true, rules: [...] }
export async function POST(request) {
  try {
    const body = await request.json();
    const providerAlias = body?.providerAlias;
    if (!providerAlias || typeof providerAlias !== "string") {
      return NextResponse.json({ error: "providerAlias required" }, { status: 400 });
    }

    if (body.replace === true) {
      if (!Array.isArray(body.rules)) {
        return NextResponse.json({ error: "rules[] required for replace" }, { status: 400 });
      }
      const rules = await replaceModelSchedules(providerAlias, body.rules);
      return NextResponse.json({ success: true, rules });
    }

    if (!Array.isArray(body.modelIds) || body.modelIds.length === 0) {
      return NextResponse.json({ error: "modelIds[] required (at least 1)" }, { status: 400 });
    }
    if (typeof body.start !== "string" || typeof body.end !== "string") {
      return NextResponse.json({ error: "start and end required (HH:MM)" }, { status: 400 });
    }

    const rule = await createModelSchedule(providerAlias, body);
    if (!rule) return NextResponse.json({ error: "Failed to create schedule" }, { status: 400 });
    return NextResponse.json({ success: true, rule });
  } catch (error) {
    console.log("Error creating model schedule:", error);
    return NextResponse.json({ error: "Failed to create model schedule" }, { status: 500 });
  }
}
