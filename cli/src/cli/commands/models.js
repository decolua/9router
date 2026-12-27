const { parseArgs } = require("node:util");

async function run([action, ...args]) {
  const { values } = parseArgs({
    args,
    options: Object.fromEntries(["provider", "filter", "marker", "include", "exclude", "port"].map(k => [k, { type: "string" }])),
  });
  const { provider, filter: mode, port = "20128", ...patterns } = values;
  if (!provider || !["list", "import"].includes(action) || !/^\d{1,5}$/.test(port)) {
    throw new Error("Usage: 9router models list|import --provider ID [--filter all|free|paid|:free|custom] [--marker TEXT] [--include GLOB] [--exclude GLOB] [--port PORT]");
  }
  const filter = mode ? { mode, ...patterns } : patterns;
  const save = action === "import";
  if (save && !Object.keys(filter).length) throw new Error("Specify a filter or use --filter all to reset");
  const url = new URL("http://127.0.0.1:" + port + "/api/providers/discovery");
  url.searchParams.set("provider", provider);
  if (!save) for (const [k, v] of Object.entries(filter)) url.searchParams.set(k, v);
  const response = await fetch(url, {
    method: save ? "PUT" : "GET",
    redirect: "error",
    headers: {
      "Content-Type": "application/json",
      ...(process.env.NINEROUTER_DASHBOARD_COOKIE ? { Cookie: process.env.NINEROUTER_DASHBOARD_COOKIE } : {}),
    },
    body: save ? JSON.stringify(filter) : undefined,
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "Dashboard request failed");
  console.log(JSON.stringify(data, null, 2));
}

module.exports = { run };
