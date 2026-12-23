import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "child_process";
import { mkdtempSync, readFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import net from "net";
import http from "http";
import http2 from "http2";

import { CursorExecutor } from "../../open-sse/executors/cursor.js";

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

describe("Cursor AgentService HTTP/2 through an HTTP proxy", () => {
  let dir;
  let key;
  let cert;
  let origin;
  let originPort;
  let proxy;
  let proxyPort;
  let seenAuth;
  const executor = new CursorExecutor();

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "cursor-h2-proxy-"));
    const keyPath = path.join(dir, "key.pem");
    const certPath = path.join(dir, "cert.pem");
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048",
      "-keyout", keyPath,
      "-out", certPath,
      "-days", "1", "-nodes",
      "-subj", "/CN=localhost",
      "-addext", "subjectAltName=DNS:localhost",
    ], { stdio: "ignore" });
    key = readFileSync(keyPath);
    cert = readFileSync(certPath);

    origin = http2.createSecureServer({ key, cert, ALPNProtocols: ["h2"] });
    origin.on("stream", (stream) => {
      stream.respond({ ":status": 200, "content-type": "text/plain" });
      stream.end("ok");
    });
    originPort = await listen(origin);

    proxy = http.createServer((req, res) => {
      res.writeHead(405);
      res.end();
    });
    proxy.on("connect", (req, socket) => {
      seenAuth = req.headers["proxy-authorization"] || null;
      const auth = Buffer.from("user:secret").toString("base64");
      if (seenAuth !== `Basic ${auth}`) {
        socket.write("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
        socket.destroy();
        return;
      }
      const upstream = net.connect(originPort, "127.0.0.1", () => {
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        upstream.pipe(socket);
        socket.pipe(upstream);
      });
      upstream.on("error", () => socket.destroy());
    });
    proxyPort = await listen(proxy);
  });

  afterAll(async () => {
    await new Promise((resolve) => proxy.close(resolve));
    await new Promise((resolve) => origin.close(resolve));
  });

  it("tunnels the h2 request and returns the origin status", async () => {
    const session = await executor.openAgentHttp2Stream(
      `https://localhost:${originPort}/agent.v1.AgentService/Run`,
      { "content-type": "application/connect+proto" },
      undefined,
      `http://user:secret@127.0.0.1:${proxyPort}`,
      { ca: cert },
    );
    session.end();
    const headers = await session.responseHeaders;
    expect(headers[":status"]).toBe(200);
    const chunk = await session.read();
    expect(Buffer.from(chunk.value).toString()).toBe("ok");
    session.close();
  });

  it("rejects when the proxy refuses CONNECT", async () => {
    await expect(executor.openAgentHttp2Stream(
      `https://localhost:${originPort}/agent.v1.AgentService/Run`,
      {},
      undefined,
      `http://127.0.0.1:${proxyPort}`,
      { ca: cert },
    )).rejects.toThrow(/proxy CONNECT failed: 407/u);
  });
});
