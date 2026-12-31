import { fetch as directFetch } from "undici";
import { isLocalRequest } from "@/dashboardGuard";
import { cursorRelayEnabled, cursorCliEndpoint } from "@/lib/managedCliSettings.js";

const ORIGIN = "https://api2.cursor.sh";
const EXCHANGE = "auth/exchange_user_api_key";
const RPC = /^(?:aiserver|agent)\.v1\.[A-Za-z][A-Za-z0-9_]*\/[A-Za-z][A-Za-z0-9_]*$/;
const REQUEST_HEADERS = new Set([
  "accept", "authorization", "content-type", "content-encoding", "user-agent", "connect-protocol-version",
  "connect-timeout-ms", "connect-content-encoding", "connect-accept-encoding", "x-request-id", "x-client-key",
]);
const RESPONSE_HEADERS = ["content-type", "connect-content-encoding", "connect-accept-encoding", "retry-after", "x-request-id", "grpc-status", "grpc-message"];
const noStore = { "cache-control": "no-store" };
const fail = (status, message) => Response.json({ message }, { status, headers: noStore });

// Cursor authenticates the caller directly. No stored account, session translation or provider fallback.
async function forward(request, { params }) {
  if (!isLocalRequest(request) || request.headers.get("host") !== new URL(cursorCliEndpoint()).host ||
      ["cookie", "origin", "sec-fetch-site"].some(name => request.headers.has(name))) return fail(403, "Local CLI only.");
  const parts = (await params).path;
  if (parts.length !== 2 || parts.some(part => /[^A-Za-z0-9_.]/.test(part))) return fail(404, "Unknown Cursor route.");
  const method = parts.join("/");
  const exchange = method === EXCHANGE;
  if (exchange && request.method !== "POST") return fail(405, "POST required.");
  if (!exchange && !RPC.test(method) && method !== "v1/traces") return fail(404, "Unknown Cursor route.");
  const auth = request.headers.get("authorization") || "";
  const valid = exchange ? /^Bearer crsr_[A-Za-z0-9._~-]+$/i : /^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/i;
  if (!valid.test(auth)) return fail(401, "Use your Cursor CLI credentials, not a 9Router key.");
  try {
    if (!await cursorRelayEnabled()) return fail(404, "Enable Cursor Agent CLI in CLI Tools first.");
    const url = new URL(`/${method}`, ORIGIN);
    const query = new URL(request.url).searchParams;
    for (const [name, value] of query) {
      if (!["connect", "encoding", "message", "base64", "compression"].includes(name)) return fail(400, "Unsupported Cursor parameter.");
      url.searchParams.append(name, value);
    }
    const headers = new Headers({ "accept-encoding": "identity" });
    for (const [name, value] of request.headers) {
      if (REQUEST_HEADERS.has(name) || name.startsWith("x-cursor-")) headers.set(name, value);
    }
    const upstream = await directFetch(url, {
      method: request.method, headers, body: request.body, duplex: "half", redirect: "error", signal: request.signal,
    });
    const output = new Headers(noStore);
    for (const name of RESPONSE_HEADERS) if (upstream.headers.has(name)) output.set(name, upstream.headers.get(name));
    return new Response(upstream.body, { status: upstream.status, headers: output });
  } catch (error) {
    console.warn("Cursor CLI relay unavailable:", error.code || error.name);
    return fail(502, "Unable to reach Cursor.");
  }
}

export { forward as GET, forward as POST };
