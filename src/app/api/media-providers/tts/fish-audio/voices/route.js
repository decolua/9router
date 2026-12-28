import { NextResponse } from "next/server";
import { getProviderConnections } from "@/models";

export const dynamic = "force-dynamic";

const ALLOWED_SORTS = new Set(["score", "task_count", "created_at"]);

// GET /api/media-providers/tts/fish-audio/voices?language=id&search=&pageSize=10&sort_by=score&self=false
export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const language = String(searchParams.get("language") || "id").trim();
  const search = String(searchParams.get("search") || "").trim();
  const rawSort = String(searchParams.get("sort_by") || "score").trim();
  const sortBy = ALLOWED_SORTS.has(rawSort) ? rawSort : "score";
  const pageSize = Math.min(30, Math.max(1, Number.parseInt(searchParams.get("pageSize") || "10", 10) || 10));
  const pageNumber = Math.max(1, Number.parseInt(searchParams.get("page") || "1", 10) || 1);
  const selfOnly = searchParams.get("self") === "true";

  const params = new URLSearchParams({
    sort_by: sortBy,
    page_size: String(pageSize),
    page_number: String(pageNumber),
  });
  if (language && language !== "all") params.set("language", language);
  if (search) params.set("title", search);
  if (selfOnly) params.set("self", "true");

  try {
    const headers = { Accept: "application/json" };
    // Optional: reuse saved fish-audio API key if present (needed only for private/self voices)
    try {
      const conns = await getProviderConnections({ provider: "fish-audio" });
      const activeConn = conns.find((c) => c.isActive !== false && (c.apiKey || c.accessToken))
        || conns.find((c) => c.apiKey || c.accessToken);
      const apiKey = activeConn?.apiKey || activeConn?.accessToken || "";
      if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;
    } catch {
      // Public catalog works without authentication
    }

    const res = await fetch(`https://api.fish.audio/model?${params.toString()}`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(12000),
      cache: "no-store",
    });

    if (!res.ok) {
      return NextResponse.json(
        { error: `Fish Audio API returned HTTP ${res.status}`, voices: [] },
        { status: 502 }
      );
    }

    const json = await res.json().catch(() => ({}));
    const items = Array.isArray(json?.items) ? json.items : [];

    const voices = items
      .map((item) => {
        const id = String(item?._id || item?.id || "").trim();
        if (!id) return null;
        const firstSample = Array.isArray(item?.samples) ? item.samples.find((s) => s?.audio) : null;
        return {
          id,
          name: String(item?.title || id).trim(),
          description: String(item?.description || "").trim().slice(0, 120),
          tags: Array.isArray(item?.tags) ? item.tags.slice(0, 5).map((t) => String(t)) : [],
          sampleUrl: firstSample?.audio ? String(firstSample.audio) : "",
        };
      })
      .filter(Boolean);

    return NextResponse.json({
      source: "fish-audio",
      total: Number(json?.total || voices.length),
      voices,
    });
  } catch (error) {
    return NextResponse.json(
      { error: error?.message || "Failed to fetch Fish Audio voices", voices: [] },
      { status: 502 }
    );
  }
}
