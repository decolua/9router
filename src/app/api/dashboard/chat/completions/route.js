import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { handleChat } from "@/sse/handlers/chat.js";
import { initTranslators } from "open-sse/translator/index.js";
import { getSettings } from "@/lib/localDb";
import { getDashboardAuthSession } from "@/lib/auth/dashboardSession";

// The Basic Chat console talks to the proxy the same way an SDK would, but it
// holds a dashboard session rather than an access key. This route is that
// bridge: it re-issues the call against /api/v1/chat/completions so the whole
// SSE pipeline, model resolution and combo rotation stay in one place instead
// of a second, thinner implementation drifting beside it.
export const dynamic = "force-dynamic";

let initialized = false;

async function ensureInitialized() {
  if (!initialized) {
    await initTranslators();
    initialized = true;
  }
}

function parseBody(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { error: "Invalid request body" };
  }
  if (typeof raw.model !== "string" || !raw.model.trim()) {
    return { error: "model is required" };
  }
  if (raw.messages !== undefined && !Array.isArray(raw.messages)) {
    return { error: "messages must be an array" };
  }
  return { body: raw };
}

// Dashboard semantics, not API-key semantics: a password sign-in is required,
// unless login is switched off for the whole instance. A key-signed session is
// refused even when it reached this far - the console is an administrator
// surface, the same as every page it is opened from.
async function hasDashboardAccess() {
  const cookieStore = await cookies();
  const session = await getDashboardAuthSession(cookieStore.get("auth_token")?.value);
  if (session && session.role !== "apikey") return true;
  if (session) return false;

  try {
    const settings = await getSettings();
    return settings?.requireLogin === false;
  } catch {
    return false;
  }
}

export async function POST(request) {
  if (!(await hasDashboardAccess())) {
    return NextResponse.json({ error: "Sign in to use the chat console" }, { status: 401 });
  }

  const parsed = parseBody(await request.json().catch(() => null));
  if (parsed.error) {
    return NextResponse.json({ error: parsed.error }, { status: 400 });
  }

  await ensureInitialized();

  // The URL decides the wire format (OpenAI here) and the endpoint name in the
  // activity log, so the forwarded request keeps the public path while the
  // client's abort signal travels with it and still stops the upstream stream.
  const url = new URL("/api/v1/chat/completions", request.url);
  const headers = new Headers({ "content-type": "application/json" });
  const userAgent = request.headers.get("user-agent");
  if (userAgent) headers.set("user-agent", userAgent);
  const accept = request.headers.get("accept");
  if (accept) headers.set("accept", accept);

  const forwarded = new Request(url, {
    method: "POST",
    headers,
    body: JSON.stringify(parsed.body),
    signal: request.signal,
  });

  return handleChat(forwarded, null, { dashboardSession: true });
}
