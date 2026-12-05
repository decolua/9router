// Read one connection's usage the way the dashboard does.
//
// It calls the usage route's own handler so token refresh, routed providers,
// API-key eligibility and the 401 retry behave exactly as they do for the quota
// page. Shared by the reset notifier and the /v1/quota API; both inject it as a
// dependency so tests never touch the network.

export async function fetchConnectionUsage(conn) {
  await import("open-sse/index.js");
  const { GET } = await import("@/app/api/usage/[connectionId]/route.js");
  const response = await GET(
    new Request(`http://localhost/api/usage/${conn.id}`),
    { params: Promise.resolve({ connectionId: conn.id }) },
  );
  return response.json();
}
