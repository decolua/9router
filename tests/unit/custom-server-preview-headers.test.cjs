const assert = require("node:assert/strict");
const http = require("node:http");
const test = require("node:test");

test("strips preview revalidation headers before forwarding HTTP requests", async () => {
  const originalCreateServer = http.createServer;
  delete require.cache[require.resolve("../../custom-server.js")];
  require("../../custom-server.js");
  const server = http.createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(req.headers));
  });

  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/settings`, {
      headers: {
        "X-Prerender-Revalidate": "client-preview-id",
        "X-Prerender-Revalidate-If-Generated": "1",
        Authorization: "Bearer test-token",
        "X-9r-Cli-Token": "test-cli-token",
      },
    });
    assert.equal(response.status, 200);
    const headers = await response.json();
    assert.equal(headers["x-prerender-revalidate"], undefined);
    assert.equal(headers["x-prerender-revalidate-if-generated"], undefined);
    assert.equal(headers.authorization, "Bearer test-token");
    assert.equal(headers["x-9r-cli-token"], "test-cli-token");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    http.createServer = originalCreateServer;
  }
});
