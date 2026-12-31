// A creation POST is an order: sent twice, it can render and bill two videos.
// videoCore.js never re-sends one, but it goes through the patched global fetch, and
// proxyFetch.js replays a request whose socket died before the response headers.
// The other video tests stub that fetch, so this file counts orders over real sockets.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import http from "node:http";
import net from "node:net";
import { handleVideoProxyCore, getVideoConfig } from "../../open-sse/handlers/videoCore.js";
import { resetDirectDispatchersForTests } from "../../open-sse/utils/proxyFetch.js";

const ENV_KEYS = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"];
const CREDENTIALS = {
  xai: { apiKey: "xai-key" },
  openrouter: { apiKey: "sk-or-key" },
  vertex: { accessToken: "vertex-tok", providerSpecificData: { projectId: "proj-1" } },
};
const PROVIDERS = Object.keys(CREDENTIALS);

let savedEnv, savedBaseUrls, servers;

function listen(server) {
  servers.push(server);
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`)));
}

/** Upstream that reads each request whole, then lets `respond` answer it or drop it. */
async function startUpstream(respond) {
  const requests = [];
  const url = await listen(http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      requests.push(req.method);
      respond(req, res, requests.length);
    });
  }));
  for (const provider of PROVIDERS) getVideoConfig(provider).baseUrl = `${url}/videos`;
  return requests;
}

async function startProxy(onConnect) {
  const proxy = http.createServer();
  proxy.on("connect", (req, client) => {
    client.on("error", () => {});
    onConnect(req, client);
  });
  process.env.HTTP_PROXY = await listen(proxy);
}

function tunnel(req, client) {
  const { hostname, port } = new URL(`http://${req.url}`);
  const target = net.connect(Number(port), hostname, () => {
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    client.pipe(target).pipe(client);
  });
  target.on("error", () => client.destroy());
}

const drop = (req) => req.socket.destroy();
const accept = (_req, res) => res.writeHead(200, { "content-type": "application/json" }).end('{"id":"job-1","status":"pending"}');

const create = (provider = "openrouter") => handleVideoProxyCore({
  provider,
  action: "generations",
  rawBody: '{"model":"some-video-model","prompt":"a paper boat"}',
  contentType: "application/json",
  credentials: { ...CREDENTIALS[provider] },
});
const poll = () => handleVideoProxyCore({ provider: "openrouter", requestId: "job-1", credentials: CREDENTIALS.openrouter });

beforeEach(() => {
  savedEnv = { ...process.env };
  for (const key of ENV_KEYS) delete process.env[key];
  savedBaseUrls = PROVIDERS.map((provider) => getVideoConfig(provider).baseUrl);
  servers = [];
  resetDirectDispatchersForTests();
});

afterEach(() => {
  process.env = savedEnv;
  PROVIDERS.forEach((provider, i) => { getVideoConfig(provider).baseUrl = savedBaseUrls[i]; });
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
});

describe("creation POST when the connection dies before the answer", () => {
  it.each(PROVIDERS)("%s: reaches the upstream once and fails", async (provider) => {
    const requests = await startUpstream(drop);
    expect((await create(provider)).status).toBe(502);
    expect(requests).toEqual(["POST"]);
  });

  it("reaches the upstream once through an environment proxy too", async () => {
    const requests = await startUpstream(drop);
    await startProxy(tunnel);
    expect((await create()).status).toBe(502);
    expect(requests).toEqual(["POST"]);
  });
});

describe("what still works", () => {
  it.each([
    ["refuses the tunnel", (client) => client.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n")],
    ["hangs up on CONNECT", (client) => client.destroy()],
  ])("creates directly when the environment proxy %s: nothing was sent yet", async (_what, refuse) => {
    const requests = await startUpstream(accept);
    await startProxy((_req, client) => refuse(client));
    expect((await create()).success).toBe(true);
    expect(requests).toEqual(["POST"]);
  });

  it("creates directly when the environment proxy is down", async () => {
    const requests = await startUpstream(accept);
    process.env.HTTP_PROXY = "http://127.0.0.1:1";
    expect((await create()).success).toBe(true);
    expect(requests).toEqual(["POST"]);
  });

  it("creates on its own connection, not on a poll's dead keep-alive socket", async () => {
    let pooled;
    const requests = await startUpstream((req, res) => {
      if (req.method === "GET") pooled = req.socket;
      else if (req.socket === pooled) return drop(req);
      accept(req, res);
    });
    await (await poll()).response.text();
    await new Promise((resolve) => setTimeout(resolve, 50)); // the socket goes back to the pool
    expect((await create()).success).toBe(true);
    expect(requests).toEqual(["GET", "POST"]);
  });

  it("replays a poll, which costs nothing", async () => {
    const requests = await startUpstream((req, res, count) => (count === 1 ? drop(req) : accept(req, res)));
    expect((await poll()).success).toBe(true);
    expect(requests).toEqual(["GET", "GET"]);
  });
});
