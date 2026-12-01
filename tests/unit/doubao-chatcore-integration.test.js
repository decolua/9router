import { beforeEach, expect, test, vi } from "vitest";

import { handleChatCore } from "../../open-sse/handlers/chatCore.js";
import { proxyAwareFetch } from "../../open-sse/utils/proxyFetch.js";

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: vi.fn() }));

vi.mock("../../open-sse/utils/requestLogger.js", () => ({
  createRequestLogger: async () => ({
    logClientRawRequest: vi.fn(),
    logRawRequest: vi.fn(),
    logTargetRequest: vi.fn(),
    logProviderResponse: vi.fn(),
    logConvertedResponse: vi.fn(),
    logError: vi.fn(),
  }),
}));

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
}));

beforeEach(() => proxyAwareFetch.mockReset());

async function dispatchThroughChatCore(model) {
  proxyAwareFetch.mockResolvedValueOnce(new Response(
    'event: CHUNK_DELTA\ndata: {"text":"hi"}\n\nevent: SSE_REPLY_END\ndata: {"end_type":1}\n\n',
    { status: 200, headers: { "content-type": "text/event-stream" } }
  ));

  const body = {
    model,
    messages: [{ role: "user", content: "hello" }],
    stream: false,
  };

  await handleChatCore({
    body,
    modelInfo: { provider: "dbw", model },
    credentials: {
      accessToken: "sessionid=test-session; sid_tt=test",
      providerSpecificData: {
        fp: "verify_abcdefgh_abcd_abcd_abcd_abcdefghijkl",
        deviceId: "7000000000000001",
        webId: "7600000000000000001",
      },
    },
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    connectionId: "test-connection",
    rtkEnabled: false,
    headroomEnabled: false,
    cavemanEnabled: false,
    ponytailEnabled: false,
    pxpipeEnabled: false,
    clientRawRequest: {
      endpoint: "/v1/chat/completions",
      body,
      headers: { accept: "application/json" },
    },
  });

  expect(proxyAwareFetch).toHaveBeenCalledTimes(1);
  return JSON.parse(proxyAwareFetch.mock.calls[0][1].body);
}

test("keeps registered Doubao metadata when chatCore dispatches the upstream model id", async () => {
  const upstream = await dispatchThroughChatCore("deepseek-v4-flash");

  expect(upstream.option.model_config.model_item_key).toBe("person-deepseek-v4-1-flash-261017");
  expect(upstream.option.model_config.model_extra_params).toEqual({
    memory_profile: "300k_230",
    total_window_size: "300000",
  });
});

test("strips thinking suffixes from the Doubao upstream model key", async () => {
  const upstream = await dispatchThroughChatCore("deepseek-v4-flash(high)");

  expect(upstream.option.model_config.model_item_key).toBe("person-deepseek-v4-1-flash-261017");
  expect(upstream.option.model_config.model_extra_params).toEqual({
    memory_profile: "300k_230",
    total_window_size: "300000",
  });
});
