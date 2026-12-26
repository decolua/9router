import { NextResponse } from "next/server";
import { getApiKeys } from "@/lib/db/index.js";
import { getChartData } from "@/lib/usageDb";

const VALID_PERIODS = new Set(["today", "24h", "7d", "30d", "60d", "all"]);

export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const period = searchParams.get("period") || "7d";

    if (!VALID_PERIODS.has(period)) {
      return NextResponse.json({ error: "Invalid period" }, { status: 400 });
    }

    if (searchParams.get("groupBy") === "key") {
      const keys = (await getApiKeys()).filter((key) => key.key);
      return NextResponse.json(await Promise.all(keys.map(async ({ id, name, key }) => (
        { id, name, points: await getChartData(period, key) }
      ))));
    }

    const data = await getChartData(period);
    return NextResponse.json(data);
  } catch (error) {
    console.error("[API] Failed to get chart data:", error);
    return NextResponse.json({ error: "Failed to fetch chart data" }, { status: 500 });
  }
}
