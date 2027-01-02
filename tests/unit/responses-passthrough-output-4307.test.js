import { describe, expect, it } from "vitest";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { createPassthroughStreamWithLogger, createSSETransformStreamWithLogger } from "../../open-sse/utils/stream.js";

const message = { type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] };
const tool = { type: "function_call", call_id: "call_1", name: "lookup", arguments: "{}" };
const done = (output_index, item) => ({ type: "response.output_item.done", output_index, item });
const completed = (output = [], id = "resp_1") => ({
  type: "response.completed",
  response: { id, status: "completed", output },
});

async function run(events, raw = false, trailingNewline = true) {
  const format = FORMATS.OPENAI_RESPONSES;
  const transform = raw
    ? createPassthroughStreamWithLogger("codex")
    : createSSETransformStreamWithLogger(format, format, "codex");
  const frames = events.map(event => "event: " + event.type + "\ndata: " + JSON.stringify(event));
  const text = frames.join("\n\n") + (trailingNewline ? "\n\n" : "");
  const output = await new Response(new Response(text).body.pipeThrough(transform)).text();
  return output.split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)));
}

describe("Responses passthrough final output (#4307)", () => {
  it.each([false, true])("fills empty output from indexed items in order, raw=%s", async raw => {
    const input = [done(1, tool), done(0, message), done(1, tool), completed()];
    const output = await run(input, raw);
    expect(output.slice(0, -1)).toEqual(input.slice(0, -1));
    expect(output.at(-1)).toEqual(completed([message, tool]));
  });

  it("restores missing output and preserves the rest of the response", async () => {
    const event = completed();
    delete event.response.output;
    event.response.metadata = { key: "value" };
    const output = await run([done(0, message), event]);
    expect(output.at(-1).response).toEqual({ ...event.response, output: [message] });
  });

  it("does not override a server result or populate incomplete or failed responses", async () => {
    for (const event of [completed([tool]), { type: "response.incomplete", response: { output: [] } },
      { type: "response.failed", response: { output: [] } }]) {
      const output = await run([done(0, message), event]);
      expect(output.find(frame => frame.type === event.type)).toEqual(event);
    }
  });

  it("skips malformed items, non-integer or negative indices, and unfinished items", async () => {
    const output = await run([done(-1, tool), done("1", tool), done(1.5, tool), done(2, null),
      done(3, {}), { ...done(4, message), type: "response.output_item.added" }, completed()]);
    expect(output.at(-1)).toEqual(completed());
  });

  it("does not mix different responses or carry items past the terminal event", async () => {
    const created = { type: "response.created", response: { id: "resp_1" } };
    const next = completed([], "resp_2");
    expect((await run([created, done(0, message), next])).at(-1)).toEqual(next);
    expect((await run([done(0, message), completed(), next])).at(-1)).toEqual(next);
    expect((await run([done(0, message), { ...created, response: { id: "resp_2" } }, next])).at(-1)).toEqual(next);
  });

  it.each([false, true])("handles a final completed frame without a trailing newline, raw=%s", async raw => {
    const output = await run([done(0, message), completed()], raw, false);
    expect(output.at(-1)).toEqual(completed([message]));
  });
});
