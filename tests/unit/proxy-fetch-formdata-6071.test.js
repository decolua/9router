// Regression for #6071 — globalThis.FormData and the app's undici FormData are
// different copies. rawFetch uses the app's undici fetch, which serialized a
// global FormData as "[object FormData]" (text/plain) and dropped every field,
// breaking Cloudflare FLUX multipart image requests.
import { afterEach, describe, expect, it } from "vitest";
import { createServer } from "node:http";

import { proxyAwareFetch } from "../../open-sse/utils/proxyFetch.js";

let server = null;

async function startCaptureServer() {
  let captured = null;
  server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      captured = {
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}/upload`, getCaptured: () => captured };
}

afterEach(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
    server = null;
  }
});

describe("proxyAwareFetch foreign FormData", () => {
  it("re-encodes a global FormData body so undici fetch sends multipart fields", async () => {
    const { url, getCaptured } = await startCaptureServer();
    const form = new FormData();
    form.append("prompt", "A mountain lake");
    form.append("width", "1792");
    form.append("height", "1024");

    const response = await proxyAwareFetch(url, { method: "POST", body: form });
    expect(response.status).toBe(200);
    await response.json();

    const captured = getCaptured();
    expect(captured.headers["content-type"]).toMatch(/^multipart\/form-data; boundary=/);
    expect(captured.body).toContain('name="prompt"');
    expect(captured.body).toContain("A mountain lake");
    expect(captured.body).toContain('name="width"');
    expect(captured.body).toContain("1792");
    expect(captured.body).not.toContain("[object FormData]");
  });

  it("still sends JSON bodies unchanged", async () => {
    const { url, getCaptured } = await startCaptureServer();
    const payload = { prompt: "A mountain lake", width: 1792 };

    const response = await proxyAwareFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    expect(response.status).toBe(200);
    await response.json();

    const captured = getCaptured();
    expect(captured.headers["content-type"]).toContain("application/json");
    expect(JSON.parse(captured.body)).toEqual(payload);
  });
});
