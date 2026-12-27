import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { once } from "node:events";
import { POST as generate } from "@/app/api/generate/route.js";
import { POST as embed } from "@/app/api/embed/route.js";

const state = vi.hoisted(() => ({ url: "", enabled: false }));
vi.mock("@/lib/localDb", async importOriginal => ({
  ...await importOriginal(), getSettings: async () => ({ requireApiKey: state.enabled }),
}));
vi.mock("@/sse/services/auth.js", async importOriginal => ({
  ...await importOriginal(),
  getProviderCredentials: vi.fn(async (_id, excluded) => excluded.size ? null : ({
    connectionId: "test", providerSpecificData: { baseUrl: state.url },
  })),
  clearAccountError: vi.fn(), markAccountUnavailable: vi.fn(async () => ({})),
}));
const received = [];
const server = createServer(async (req, res) => {
  let text = "";
  for await (const part of req) text += part;
  const body = JSON.parse(text);
  received.push([req.url, body]);
  const answer = { model: body.model, done: true, done_reason: "stop", prompt_eval_count: 7, eval_count: 1 };
  if (req.url === "/api/embed") {
    res.setHeader("Content-Type","application/json");
    res.end(JSON.stringify({ embeddings: [[0.1, 0.2]], prompt_eval_count: 7 }));
  } else if (body.stream) {
    res.setHeader("Content-Type","application/x-ndjson");
    res.write(JSON.stringify({ response: "middle", done: false })+"\n");
    res.end(JSON.stringify({ ...answer, response: "" })+"\n");
  } else {
    res.setHeader("Content-Type","application/json");
    res.end(JSON.stringify({ ...answer, response: "middle" }));
  }
});
beforeAll(async () => {
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  state.url = "http://127.0.0.1:" + server.address().port;
});
afterAll(() => server.close());
function post(path, body) {
  return new Request("http://localhost/api/" + path, { method: "POST", body: JSON.stringify(body) });
}
it.each([false,true])("delivers a suffix through the gateway with stream=%s", async stream => {
  const res = await generate(post("generate", { model: "ollama-local/m", prompt:"a", suffix:"z", stream }));
  const lines = (await res.text()).trim().split("\n").map(line => JSON.parse(line));
  expect(received.at(-1)).toEqual(["/api/generate", expect.objectContaining({ prompt:"a", suffix:"z", model:"m" })]);
  expect(lines.map(l => l.response).join("")).toBe("middle");
  expect(lines.filter(l => l.done)).toHaveLength(1);
});
it("sends truncate=false to embed", async () => {
  const res = await embed(post("embed", {model:"ollama-local/e", input:["x"], truncate:false}));
  expect(await res.json()).toMatchObject({ embeddings:[[0.1,0.2]], prompt_eval_count:7 });
  expect(received.at(-1)).toEqual(["/api/embed", {input:["x"], model:"e", truncate:false}]);
});
it("checks API key requirements before contacting either native endpoint", async () => {
  state.enabled = true;
  const count = received.length;
  expect((await generate(post("generate", {model:"ollama-local/m", prompt:"a", suffix:"b"}))).status).toBe(401);
  expect((await embed(post("embed", {model:"ollama-local/e", input:"x", truncate:false}))).status).toBe(401);
  expect(received).toHaveLength(count);
});
