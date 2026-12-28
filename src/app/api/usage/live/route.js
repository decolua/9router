import { getLiveThroughput } from "@/lib/usageDb";

export const dynamic = "force-dynamic";

export async function GET() {
  return Response.json(getLiveThroughput(), { headers: { "Cache-Control": "no-store" } });
}
