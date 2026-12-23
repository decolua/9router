import { beforeEach, expect, it, vi } from "vitest";
import { POST, OPTIONS } from "@/app/api/v1beta/models/[...path]/route.js";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";
import { getProviderCredentials, isValidApiKey, markAccountUnavailable } from "@/sse/services/auth.js";
import { enforceKeyAccessResolved } from "@/sse/services/keyAccess.js";

vi.mock("@/sse/handlers/chat.js", () => ({ handleChat: vi.fn() }));
vi.mock("open-sse/translator/index.js", () => ({ initTranslators: vi.fn() }));
vi.mock("@/shared/constants/models", () => ({ PROVIDER_MODELS: {} }));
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

const model = "gemini-2.5-flash";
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
  expect(enforceKeyAccessResolved).toHaveBeenCalledWith({}, expect.any(String), "gemini", model);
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

const content = { parts: [{ text: "سلام" }] };
const payload = { contents: [content] };
const action = ":countTokens";
function run(body = payload, path = [model + action]) {
  return POST(request(body), { params: Promise.resolve({ path }) });
}

it.each([[false], [true]])("forwards the native request with provider prefix %s", async qualified => {
  const data = { totalTokens: 7, promptTokensDetails: [] };
  proxyAwareFetch.mockResolvedValue(Response.json(data));
  const result = await run(payload, qualified ? ["gemini", model + action] : [model + action]);
  expect(await result.json()).toEqual(data);
  const [url, options] = proxyAwareFetch.mock.calls[0];
  expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/models/" + model + action);
  expect(options.headers["x-goog-api-key"]).toBe("upstream");
  expect(JSON.parse(options.body)).toMatchObject(payload);
});

it.each([["other", model + action], ["extra", "gemini", model + action], ["bad/model" + action]])(
  "rejects invalid routing %s", async (...path) => {
    expect((await run(payload, path)).status).toBe(400);
    expect(proxyAwareFetch).not.toHaveBeenCalled();
  });

it("keeps the generation context and binds its model", async () => {
  proxyAwareFetch.mockResolvedValue(Response.json({ totalTokens: 9 }));
  const nested = { ...payload, systemInstruction: content, tools: [] };
  expect((await run({ generateContentRequest: nested })).status).toBe(200);
  expect(JSON.parse(proxyAwareFetch.mock.calls[0][1].body)).toEqual({
    generateContentRequest: { ...nested, model: "models/" + model },
  });
});

it.each([{ contents: [] }, { generateContentRequest: { ...payload, model: "other" } },
  { ...payload, generateContentRequest: payload }])("rejects ambiguous inputs", async body => {
  expect((await run(body)).status).toBe(400);
  expect(proxyAwareFetch).not.toHaveBeenCalled();
});
