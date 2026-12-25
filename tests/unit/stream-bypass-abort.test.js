import { afterEach, expect, it, vi } from "vitest";
import { EventEmitter, getEventListeners, once } from "node:events";
import { Readable } from "node:stream";
import dns from "node:dns";
import net from "node:net";
import https from "node:https";
import forge from "node-forge";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";

const hostname = "cloudcode-pa.googleapis.com";
const url = `https://${hostname}/v1internal:streamGenerateContent?alt=sse`;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each([
  ["ordinary timeout", "", false, true],
  ["stream timeout", "300", false, false],
  ["strict proxy", "", true, false],
  ["caller timeout", "", false, false],
])("handles a silent proxy before DNS bypass: %s", async (scenario, limit, strictProxy, fallsBack) => {
  vi.stubEnv("NO_PROXY", "*");
  vi.stubEnv("FETCH_CONNECT_TIMEOUT_MS", "600");
  vi.stubEnv("STREAM_HEADERS_TIMEOUT_MS", limit);
  vi.resetModules();
  const { BaseExecutor } = await import("open-sse/executors/base.js");
  await import("undici");
  const sockets = new Set();
  const proxy = net.createServer(socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.resume();
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const lookup = vi.spyOn(dns.Resolver.prototype, "resolve4").mockImplementation((_, cb) => cb(null, ["127.0.0.1"]));
  const dial = net.Socket.prototype.connect;
  vi.spyOn(net.Socket.prototype, "connect").mockImplementation(function (...args) {
    if (args[0] !== 443) return dial.apply(this, args);
    if (args[1] !== "127.0.0.1") throw new Error("Unexpected bypass IP");
    queueMicrotask(args[2]);
    return this;
  });
  vi.spyOn(https, "request").mockImplementation((_options, callback) => {
    const req = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn(), destroy: vi.fn() });
    queueMicrotask(() => callback(Object.assign(Readable.from([Buffer.from("bypass")]), { statusCode: 200, headers: {} })));
    return req;
  });
  const executor = new BaseExecutor("test", { baseUrl: url, retry: { 502: { attempts: 0 } } });
  const proxyOptions = { enabled: true, url: `http://127.0.0.1:${proxy.address().port}`, strictProxy };
  let accepted = false;
  const caller = new AbortController();
  proxy.once("connection", () => {
    accepted = true;
    if (scenario === "caller timeout") caller.abort(new DOMException("Caller timed out", "TimeoutError"));
  });
  try {
    const pending = executor.execute({ body: {}, credentials: {}, proxyOptions, signal: caller.signal });
    if (fallsBack) {
      const { response } = await pending;
      expect(await response.text()).toBe("bypass");
    } else if (scenario === "caller timeout") {
      await expect(pending).rejects.toThrow("Caller timed out");
    } else {
      await expect(pending).rejects.toThrow("Upstream did not send response headers");
    }
    expect(accepted).toBe(true);
    expect(lookup).toHaveBeenCalledTimes(fallsBack ? 1 : 0);
  } finally {
    proxy.close();
    for (const socket of sockets) socket.destroy();
  }
}, 12000);

it("cancels DNS resolution without trying a fallback", async () => {
  vi.stubEnv("NO_PROXY", "*");
  const lookup = vi.spyOn(dns.Resolver.prototype, "resolve4").mockImplementation((_, cb) => {
    vi.spyOn(dns.Resolver.prototype, "cancel").mockImplementation(() => cb(new Error("cancelled")));
  });
  const controller = new AbortController();
  const directFetch = vi.fn();
  const pending = proxyAwareFetch(url.replace(hostname, "api2.cursor.sh"), { signal: controller.signal, directFetch });
  await vi.waitFor(() => expect(lookup).toHaveBeenCalledOnce());
  controller.abort();
  await expect(pending).rejects.toBe(controller.signal.reason);
  expect(directFetch).not.toHaveBeenCalled();
  expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
});

it.each(["abort", "headers", "error"])("cleans up a DNS bypass on %s", async (outcome) => {
  vi.stubEnv("NO_PROXY", "*");
  vi.spyOn(dns.Resolver.prototype, "resolve4").mockImplementation((_, cb) => cb(null, ["127.0.0.1"]));
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const peer = once(server, "connection");
  const connect = net.Socket.prototype.connect;
  const dial = vi.spyOn(net.Socket.prototype, "connect").mockImplementation(function (port, ip, cb) {
    if (port !== 443 || ip !== "127.0.0.1") throw new Error("Unexpected connection");
    return connect.call(this, server.address().port, ip, cb);
  });
  const req = Object.assign(new EventEmitter(), { end: vi.fn(), destroy: vi.fn() });
  const request = vi.spyOn(https, "request").mockImplementation((_options, callback) => {
    if (outcome === "headers") callback(Object.assign(Readable.from([Buffer.from("ok")]), { statusCode: 200, headers: {} }));
    return req;
  });
  const controller = new AbortController();
  const { signal } = controller;
  const directFetch = vi.fn().mockResolvedValue(new Response("fallback"));
  const pending = proxyAwareFetch(url, { signal, directFetch });
  const [socket] = await peer;
  const closed = once(socket, "close");
  try {
    await vi.waitFor(() => expect(req.end).toHaveBeenCalledOnce());
    const [options] = request.mock.calls[0];
    expect(options.servername).toBe(hostname);
    expect(options.headers.Host).toBe(hostname);
    expect(options.rejectUnauthorized).not.toBe(false);
    expect(options.checkServerIdentity).toBeUndefined();
    if (outcome === "abort") {
      controller.abort();
      await expect(pending).rejects.toBe(signal.reason);
      expect(directFetch).not.toHaveBeenCalled();
      expect(req.destroy).toHaveBeenCalledOnce();
      await closed;
    } else if (outcome === "error") {
      req.emit("error", new Error("connection lost"));
      expect(await (await pending).text()).toBe("fallback");
      await closed;
    } else {
      expect((await pending).status).toBe(200);
      controller.abort();
      expect(req.destroy).not.toHaveBeenCalled();
    }
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
    expect(dial).toHaveBeenCalledOnce();
  } finally {
    socket.destroy();
    server.close();
  }
}, 2500);

it("keeps the pinned TLS identity and closes a silent HTTPS peer", async () => {
  vi.stubEnv("NO_PROXY", "*");
  // Throwaway identity for this loopback server only; never touch the machine's trust store.
  const { pki } = forge;
  const keys = pki.rsa.generateKeyPair(2048);
  const cert = pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = "01";
  cert.validity.notAfter = new Date(Date.now() + 86400000);
  cert.setSubject([{ name: "commonName", value: hostname }]);
  cert.setIssuer(cert.subject.attributes);
  cert.setExtensions([{ name: "subjectAltName", altNames: [{ type: 2, value: hostname }] }]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  const ca = pki.certificateToPem(cert);
  let server;
  const controller = new AbortController();
  vi.stubEnv("STREAM_HEADERS_TIMEOUT_MS", "500");
  vi.stubEnv("FETCH_CONNECT_TIMEOUT_MS", "5000");
  vi.resetModules();
  const { BaseExecutor } = await import("open-sse/executors/base.js");
  try {
    server = https.createServer({ key: pki.privateKeyToPem(keys.privateKey), cert: ca });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    vi.spyOn(dns.Resolver.prototype, "resolve4").mockImplementation((_, cb) => cb(null, ["127.0.0.1"]));
    const connect = net.Socket.prototype.connect;
    vi.spyOn(net.Socket.prototype, "connect").mockImplementation(function (port, ip, cb) {
      if (port !== 443 || ip !== "127.0.0.1") throw new Error("Unexpected connection");
      return connect.call(this, server.address().port, ip, cb);
    });
    const request = https.request;
    vi.spyOn(https, "request").mockImplementation((options, callback) => request({ ...options, ca }, callback));
    const directFetch = vi.fn().mockResolvedValue(new Response("fallback"));
    const received = once(server, "request");
    const executor = new BaseExecutor("test", { baseUrl: url, retry: { 502: { attempts: 0 } } });
    const pending = executor.execute({ body: {}, credentials: {}, signal: controller.signal, directFetch });
    const [req] = await received;
    // A cancelled TLS connection may reset before the close event.
    const closed = new Promise(resolve => req.socket.once("close", resolve));
    expect(req.socket.servername).toBe(hostname);
    expect(req.headers.host).toBe(hostname);
    await expect(pending).rejects.toThrow("Upstream did not send response headers within 500 ms");
    await closed;
    expect(directFetch).not.toHaveBeenCalled();
    const mismatch = await proxyAwareFetch(url.replace(hostname, "daily-cloudcode-pa.googleapis.com"), { directFetch, signal: AbortSignal.timeout(1500) });
    expect(await mismatch.text()).toBe("fallback");
    expect(directFetch).toHaveBeenCalledOnce();
  } finally {
    controller.abort();
    server?.close();
    server?.closeAllConnections();
  }
}, 12000);
