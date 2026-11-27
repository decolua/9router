import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

// Bridge pairing proxy.
//
// The dashboard cannot talk to the bridge directly (it is bound to loopback and
// has no CORS), so the pairing API is forwarded here. Targets are fixed per
// provider so this route can never be aimed at an arbitrary host.
const BRIDGE_BASES = {
  "metaai-wa": process.env.META_AI_BRIDGE_URL || "http://127.0.0.1:8788",
};

function resolveBase(id) {
  const configured = BRIDGE_BASES[id];
  if (!configured) return null;
  return configured.replace(/\/+$/, "").replace(/\/v1$/, "");
}

async function callBridge(base, init) {
  return fetch(`${base}/v1/pairing`, {
    cache: "no-store",
    signal: AbortSignal.timeout(50000),
    ...init,
  });
}

export async function GET(_request, { params }) {
  const base = resolveBase(params.id);
  if (!base) {
    return NextResponse.json({ state: "unsupported", error: "unknown bridge provider" }, { status: 404 });
  }
  try {
    const res = await callBridge(base);
    const data = await res.json();
    return NextResponse.json(data, { status: res.status });
  } catch {
    return NextResponse.json({ state: "offline", error: "the bridge process is not running" });
  }
}

export async function POST(request, { params }) {
  const base = resolveBase(params.id);
  if (!base) {
    return NextResponse.json({ error: { message: "unknown bridge provider" } }, { status: 404 });
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: { message: "invalid JSON body" } }, { status: 400 });
  }
  try {
    const res = await callBridge(base, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: body?.phone ?? "" }),
    });
    const data = await res.json();
    return NextResponse.json(data, { status: res.status });
  } catch {
    return NextResponse.json(
      { error: { message: "the bridge process is not running" } },
      { status: 503 }
    );
  }
}

// Unlink: the stored session lives in the bridge's own database, so only the
// bridge can forget it. Used when the operator wants to pair a different number.
export async function DELETE(_request, { params }) {
  const base = resolveBase(params.id);
  if (!base) {
    return NextResponse.json({ error: { message: "unknown bridge provider" } }, { status: 404 });
  }
  try {
    const res = await callBridge(base, { method: "DELETE" });
    const data = await res.json();
    return NextResponse.json(data, { status: res.status });
  } catch {
    return NextResponse.json(
      { error: { message: "the bridge process is not running" } },
      { status: 503 }
    );
  }
}
