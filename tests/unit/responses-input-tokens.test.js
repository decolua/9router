import { beforeEach, expect, it, vi } from "vitest";
import { POST, OPTIONS } from "@/app/api/v1/responses/input_tokens/route.js";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";
import { getProviderCredentials, isValidApiKey, markAccountUnavailable } from "@/sse/services/auth.js";
import { enforceKeyAccessResolved } from "@/sse/services/keyAccess.js";


vi.mock("@/lib/localDb", () => ({ getSettings: async () => ({ requireApiKey: true }) }));
vi.mock("@/sse/services/auth.js", () => ({
  isValidApiKey: vi.fn(), getProviderCredentials: vi.fn(),
  markAccountUnavailable: vi.fn(), clearAccountError: vi.fn(),
}));
vi.mock("@/sse/services/keyAccess.js", () => ({
  getKeyAccessContext: async () => ({}), enforceKeyAccessResolved: vi.fn(),
  extractClientApiKey: req => req.headers.get("x-api-key"),
}));
vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: vi.fn() }));

const model = "gpt-4.1";
beforeEach(() => {
  vi.resetAllMocks();
  getProviderCredentials.mockResolvedValue({ apiKey: "upstream", connectionId: "a" });
  isValidApiKey.mockResolvedValue(true);
});

function request(body) {
  return new Request("http://localhost/api/fixture?key=private", {
    method: "POST", headers: { "x-api-key": "client" }, body: body instanceof FormData ? body : JSON.stringify(body),
  });
}

it("allows CORS preflight", async () => {
  expect((await OPTIONS()).headers.get("access-control-allow-methods")).toContain("POST");
});

it("checks authentication and resolved access before selecting a connection", async () => {
  isValidApiKey.mockResolvedValueOnce(false);
  expect((await run()).status).toBe(401);
  enforceKeyAccessResolved.mockResolvedValueOnce(new Response(null, { status: 403 }));
  expect((await run()).status).toBe(403);
  expect(enforceKeyAccessResolved).toHaveBeenCalledWith({}, expect.any(String), "openai", model);
  expect(getProviderCredentials).not.toHaveBeenCalled();
});

it("keeps retry timing and drops private diagnostics", async () => {
  proxyAwareFetch.mockResolvedValue(new Response("private", { status: 429, headers: { "Retry-After": "9" } }));
  markAccountUnavailable.mockResolvedValue({ shouldFallback: false });
  const result = await run();
  expect(result.status).toBe(429);
  expect(result.headers.get("retry-after")).toBe("9");
  expect(await result.text()).not.toContain("private");
});

it("rejects unexpected successful payloads", async () => {
  proxyAwareFetch.mockResolvedValue(new Response("<html>login</html>"));
  expect((await run()).status).toBe(502);
});

function run(body = { model, input: "hello" }) {
  return POST(request(body));
}

it("counts a qualified model with messages, tools and instructions without generation", async () => {
  const input = [{ role: "user", content: "سلام" }];
  const tools = [{ type: "function", name: "lookup" }];
  proxyAwareFetch.mockResolvedValue(Response.json({ input_tokens: 17 }));
  const result = await run({ model: "openai/" + model, input, tools, instructions: "brief" });
  expect(await result.json()).toEqual({ object: "response.input_tokens", input_tokens: 17 });
  const [url, options] = proxyAwareFetch.mock.calls[0];
  expect(url).toBe("https://api.openai.com/v1/responses/input_tokens");
  expect(options.headers.Authorization).toBe("Bearer upstream");
  expect(JSON.parse(options.body)).toEqual({ model, input, tools, instructions: "brief" });
});

it.each([{ model: "other/m" }, { max_output_tokens: 10 }, { previous_response_id: "r" },
  { input: [{ content: [{ file_id: "file" }] }] }, { input: 5 }])("rejects invalid input %j", async override => {
  expect((await run({ model, input: "x", ...override })).status).toBe(400);
  expect(proxyAwareFetch).not.toHaveBeenCalled();
});

it("retries an eligible error with a different connection", async () => {
  getProviderCredentials.mockResolvedValueOnce({ apiKey: "old", connectionId: "b" });
  markAccountUnavailable.mockResolvedValue({ shouldFallback: true });
  proxyAwareFetch.mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ input_tokens: 0 }));
  expect((await run()).status).toBe(200);
  expect(proxyAwareFetch).toHaveBeenCalledTimes(2);
});
