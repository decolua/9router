import { NextResponse } from "next/server";
import { getRequestDetailById } from "@/lib/db/repos/requestDetailsRepo.js";

export const dynamic = "force-dynamic";

function pickText(data) {
  // Providers hand back different envelopes; dig out the assistant text for a
  // human-readable diff instead of showing raw JSON.
  try {
    if (data?.choices?.[0]?.message?.content) return String(data.choices[0].message.content);
    if (data?.content?.[0]?.text) return String(data.content[0].text);
    if (typeof data === "string") return data;
  } catch { /* fall through */ }
  return JSON.stringify(data ?? null);
}

export async function POST(request, { params }) {
  const { id } = await params;
  const detail = await getRequestDetailById(id);
  if (!detail) return NextResponse.json({ error: { message: "Request detail not found" } }, { status: 404 });

  const stored = detail.data || detail;
  const cfg = stored.request || {};
  if (!Array.isArray(cfg.messages) || !cfg.model) {
    return NextResponse.json({ error: { message: "Stored request has no replayable messages/model" } }, { status: 409 });
  }

  const origin = new URL(request.url).origin;
  const startedAt = Date.now();
  const res = await fetch(`${origin}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(request.headers.get("authorization") ? { authorization: request.headers.get("authorization") } : {}),
      ...(request.headers.get("cookie") ? { cookie: request.headers.get("cookie") } : {}),
    },
    // Force non-streaming: the replay is compared as a single document.
    body: JSON.stringify({ model: cfg.model, messages: cfg.messages, stream: false }),
    signal: AbortSignal.timeout(120000),
  });
  const replay = await res.json().catch(() => null);
  const replayMs = Date.now() - startedAt;

  const beforeText = pickText(stored.response);
  const afterText = pickText(replay);
  const beforeUsage = stored.response?.usage || stored.usage || null;
  const afterUsage = replay?.usage || null;

  return NextResponse.json({
    id,
    model: cfg.model,
    replayStatus: res.status,
    replayMs,
    identical: beforeText === afterText,
    before: { text: beforeText, usage: beforeUsage },
    after: { text: afterText, usage: afterUsage },
    usageDelta: beforeUsage && afterUsage
      ? {
          promptTokens: (afterUsage.prompt_tokens || 0) - (beforeUsage.prompt_tokens || 0),
          completionTokens: (afterUsage.completion_tokens || 0) - (beforeUsage.completion_tokens || 0),
        }
      : null,
  });
}
