import { it, expect, vi } from "vitest";
import { createSSETransformStreamWithLogger } from "../../open-sse/utils/stream.js";
import { buildOnStreamComplete } from "../../open-sse/handlers/chatCore/streamingHandler.js";
import { saveRequestDetail } from "@/lib/usageDb.js";

vi.mock("@/lib/usageDb.js", () => ({
  saveRequestDetail: vi.fn(async () => {}),
  appendRequestLog: async () => {},
  saveRequestUsage: async () => {},
}));

async function replay(events, format = "openai") {
  saveRequestDetail.mockClear();
  const body = { model: "test" };
  const { onStreamComplete } = buildOnStreamComplete({
    body, provider: "codex", model: body.model, stream: true, requestStartTime: Date.now(),
  });
  const transform = createSSETransformStreamWithLogger(
    "openai-responses", format, "codex", null, null, body.model, null, body, onStreamComplete
  );
  const raw = events.map(event => "data: " + JSON.stringify(event) + "\n\n").join("");
  const output = await new Response(new Response(raw).body.pipeThrough(transform)).text();
  expect(saveRequestDetail).toHaveBeenCalledTimes(1);
  const [detail] = saveRequestDetail.mock.calls[0];
  expect(JSON.stringify(detail)).not.toContain("private");
  expect(detail.response.content).toBe(detail.providerResponse);
  return { output, label: detail.providerResponse };
}

const completed = { type: "response.completed", response: { status: "completed", output: [] } };
it.each(["openai", "openai-responses"])("labels tool-only responses for %s", async format => {
  const item = { id: "fc_0", type: "function_call", call_id: "call_0", name: "private_name" };
  const { output, label } = await replay([
    { type: "response.output_item.added", item },
    { type: "response.function_call_arguments.delta", item_id: item.id, delta: '{"private":1}' },
    completed,
  ], format);
  expect(output).toContain("private");
  expect(label).toBe("[Streaming tool calls]");
});

it("recognizes text without saving the delta", async () => {
  const { output, label } = await replay([{ type: "response.output_text.delta", delta: "private" }, completed]);
  expect(output).toContain("private");
  expect(label).toBe("[Streaming text not captured]");
});

it("recognizes custom calls present only in terminal output", async () => {
  const output = [{ type: "custom_tool_call", name: "private_name", input: "private" }];
  expect((await replay([{ type: "response.completed", response: { output } }])).label)
    .toBe("[Streaming tool calls]");
});

it("keeps the empty marker for empty output", async () => {
  expect((await replay([completed])).label).toBe("[Empty streaming response]");
});
