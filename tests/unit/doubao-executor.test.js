import assert from "node:assert/strict";
import { beforeEach, test, vi } from "vitest";

import { proxyAwareFetch } from "../../open-sse/utils/proxyFetch.js";
import { DoubaoExecutor } from "../../open-sse/executors/doubao.js";
import { getExecutor } from "../../open-sse/executors/index.js";

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: vi.fn() }));

beforeEach(() => proxyAwareFetch.mockReset());

function credentials(overrides = {}) {
  return {
    accessToken: "sessionid=test-session; sid_tt=test",
    providerSpecificData: {
      fp: "verify_abcdefgh_abcd_abcd_abcd_abcdefghijkl",
      deviceId: "7000000000000001",
      webId: "7600000000000000001",
    },
    ...overrides,
  };
}

function sseResponse() {
  return new Response(
    'event: CHUNK_DELTA\ndata: {"text":"hi"}\n\nevent: SSE_REPLY_END\ndata: {"end_type":1}\n\n',
    { status: 200, headers: { "content-type": "text/event-stream" } }
  );
}

test("is registered for dbw and doubao-work", () => {
  assert.ok(getExecutor("dbw") instanceof DoubaoExecutor);
  assert.ok(getExecutor("doubao-work") instanceof DoubaoExecutor);
});

test("posts the work-mode body with Cookie and no Authorization", async () => {
  proxyAwareFetch.mockResolvedValueOnce(sseResponse());
  const executor = new DoubaoExecutor("doubao-work");
  const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const result = await executor.execute({
      model: "doubao-work/auto",
      body: { model: "doubao-work/auto", messages: [{ role: "user", content: "hello" }], reasoning_effort: "high" },
      stream: true,
      credentials: credentials(),
      log: { debug: () => {} },
      proxyOptions: { proxy: "http://proxy.test" },
    });
    const [url, init, proxyOptions] = proxyAwareFetch.mock.calls[0];
    const params = new URL(url).searchParams;
    assert.equal(params.get("device_id"), "7000000000000001");
    assert.equal(params.get("tea_uuid"), "7000000000000001");
    assert.equal(params.get("fp"), "verify_abcdefgh_abcd_abcd_abcd_abcdefghijkl");
    assert.equal(params.get("web_id"), "7600000000000000001");
    assert.equal(init.headers.Cookie, credentials().accessToken);
    assert.equal(init.headers.Authorization, undefined);
    assert.match(init.headers["User-Agent"], /SamanthaDoubao\/2\.32\.6/);
    assert.equal(init.body.includes('"model_item_key":"9"'), true);
    assert.equal(init.body.includes('"reasoning_effort":5'), true);
    assert.deepEqual(proxyOptions, { proxy: "http://proxy.test" });
    assert.equal(result.response.headers.get("content-type"), "text/event-stream");
    assert.equal(executor.noAuth, true);

    const output = await result.response.text();
    assert.match(output, /"content":"hi"/);
    assert.match(output, /data: \[DONE\]/);

    const requestLog = logSpy.mock.calls.map((args) => args.join(" ")).find((line) => line.includes("DBG:FETCH") && line.includes("→"));
    assert.ok(requestLog, "expected the upstream request debug log");
    for (const value of ["7000000000000001", "verify_abcdefgh_abcd_abcd_abcd_abcdefghijkl", "7600000000000000001"]) {
      assert.equal(requestLog.includes(value), false, `debug log leaked ${value}`);
    }
    for (const name of ["device_id", "tea_uuid", "fp", "web_id"]) {
      assert.match(requestLog, new RegExp(`${name}=(?:\\[REDACTED\\]|%5BREDACTED%5D)`));
    }
  } finally {
    logSpy.mockRestore();
  }
});

test("passes unknown custom model ids through as model_item_key", async () => {
  proxyAwareFetch.mockResolvedValueOnce(sseResponse());
  await new DoubaoExecutor().execute({
    model: "dbw/person-new-model-261201",
    body: { messages: [{ role: "user", content: "hello" }] },
    stream: true,
    credentials: credentials(),
  });
  const body = JSON.parse(proxyAwareFetch.mock.calls[0][1].body);
  assert.equal(body.option.model_config.model_item_key, "person-new-model-261201");
  assert.equal(body.option.model_config.model_extra_params.memory_profile, "256k");
});

test("returns non-2xx responses untouched", async () => {
  const upstream = new Response("rate limited", { status: 429, headers: { "content-type": "text/plain" } });
  proxyAwareFetch.mockResolvedValueOnce(upstream);
  const result = await new DoubaoExecutor().execute({
    model: "dbw/auto",
    body: { messages: [{ role: "user", content: "hello" }] },
    stream: true,
    credentials: credentials(),
  });
  assert.equal(result.response, upstream);
});

test("rejects a 2xx non-SSE response", async () => {
  proxyAwareFetch.mockResolvedValueOnce(new Response("not sse", {
    status: 200,
    headers: { "content-type": "application/json" },
  }));
  await assert.rejects(
    () => new DoubaoExecutor().execute({
      model: "dbw/auto",
      body: { messages: [{ role: "user", content: "hello" }] },
      stream: true,
      credentials: credentials(),
    }),
    /non-SSE/
  );
});

test("maps invalid user input to 400 without calling upstream", async () => {
  const result = await new DoubaoExecutor().execute({
    model: "dbw/auto",
    body: { messages: [{ role: "assistant", content: "no user" }] },
    stream: true,
    credentials: credentials(),
  });
  assert.equal(result.response.status, 400);
  assert.equal(proxyAwareFetch.mock.calls.length, 0);
  assert.match((await result.response.json()).error.message, /user/);
});
