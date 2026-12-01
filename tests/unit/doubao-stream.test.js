import assert from "node:assert/strict";
import { test } from "vitest";

import { transformDoubaoStream } from "../../open-sse/utils/doubaoStream.js";

const encoder = new TextEncoder();

function upstream(frames) {
  return new ReadableStream({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      controller.close();
    },
  });
}

function event(name, data) {
  return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
}

async function collect(stream) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let raw = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    raw += decoder.decode(value, { stream: true });
  }
  raw += decoder.decode();
  return raw;
}

function chunks(raw) {
  return raw
    .split("\n\n")
    .filter((frame) => frame.startsWith("data: ") && frame !== "data: [DONE]")
    .map((frame) => JSON.parse(frame.slice(6)));
}

test("maps chunk delta, reasoning titles, ack and reply end into OpenAI SSE", async () => {
  const answer = event("CHUNK_DELTA", { text: "答案" });
  const reasoning = event("STREAM_CHUNK", {
    patch_op: [{
      patch_value: {
        content_block: [{ block_type: 10040, content: { thinking_block: { streaming_title: "正在思考" } } }],
      },
    }],
  });
  const ack = event("SSE_ACK", { ack_client_meta: { conversation_id: "conv-1", section_id: "section-1" } });
  const end = event("SSE_REPLY_END", { end_type: 1, msg_finish_attr: { brief: "ignored brief" } });
  const raw = await collect(transformDoubaoStream(
    upstream([answer, reasoning, ack, end, event("CHUNK_DELTA", { text: "ignored after end" })]),
    { heartbeatMs: 60000 }
  ));
  const output = chunks(raw);

  assert.deepEqual(output.map((chunk) => chunk.choices[0].delta).map((delta) => delta.content).filter(Boolean), ["答案"]);
  assert.deepEqual(output.map((chunk) => chunk.choices[0].delta).map((delta) => delta.reasoning_content).filter(Boolean), ["正在思考"]);
  assert.equal(output.at(-1).choices[0].finish_reason, "stop");
  assert.ok(raw.includes("data: [DONE]\n\n"));
  assert.ok(!raw.includes("conv-1"));
  assert.ok(!raw.includes("section-1"));
});

test("STREAM_CHUNK 10000 is a fallback that stops after the first CHUNK_DELTA", async () => {
  const fallback = event("STREAM_CHUNK", {
    patch_op: [{
      patch_value: {
        content_block: [{ block_type: 10000, content: { text_block: { text: "fallback" } } }],
      },
    }],
  });
  const delta = event("CHUNK_DELTA", { text: "delta" });
  const after = event("STREAM_CHUNK", {
    patch_op: [{
      patch_value: {
        content_block: [{ block_type: 10000, content: { text_block: { text: "ignored" } } }],
      },
    }],
  });
  const raw = await collect(transformDoubaoStream(
    upstream([fallback, delta, after, event("SSE_REPLY_END", { end_type: 1 })]),
    { heartbeatMs: 60000 }
  ));
  assert.deepEqual(chunks(raw).map((chunk) => chunk.choices[0].delta.content).filter(Boolean), ["fallback", "delta"]);
});

test("emits incremental reasoning title changes and ignores repeated titles", async () => {
  const title = (value) => event("STREAM_CHUNK", {
    patch_op: [{
      patch_value: {
        content_block: [{ block_type: 10040, content: { thinking_block: { streaming_title: value } } }],
      },
    }],
  });
  const raw = await collect(transformDoubaoStream(
    upstream([title("计划"), title("计划"), title("计划步骤"), title("其他步骤"), event("SSE_REPLY_END", { end_type: 1 })]),
    { heartbeatMs: 60000 }
  ));
  assert.deepEqual(
    chunks(raw).map((chunk) => chunk.choices[0].delta.reasoning_content).filter(Boolean),
    ["计划", "步骤", "其他步骤"]
  );
});

test("uses brief only when there is no body and emits empty response otherwise", async () => {
  const brief = await collect(transformDoubaoStream(
    upstream([event("SSE_REPLY_END", { end_type: 1, msg_finish_attr: { brief: "简短回答" } })]),
    { heartbeatMs: 60000 }
  ));
  assert.equal(chunks(brief).find((chunk) => chunk.choices[0].delta.content)?.choices[0].delta.content, "简短回答");

  const empty = await collect(transformDoubaoStream(
    upstream([event("SSE_REPLY_END", { end_type: 1 })]),
    { heartbeatMs: 60000 }
  ));
  assert.equal(chunks(empty).find((chunk) => chunk.choices[0].delta.content)?.choices[0].delta.content, "(空响应)");
});

test("ignores malformed frames and unknown events but still finishes cleanly", async () => {
  const raw = await collect(transformDoubaoStream(
    upstream(["event: UNKNOWN\ndata: {}\n\n", "event: CHUNK_DELTA\ndata: not-json\n\n", event("SSE_REPLY_END", { end_type: 1 })]),
    { heartbeatMs: 60000 }
  ));
  assert.equal(chunks(raw).find((chunk) => chunk.choices[0].delta.content)?.choices[0].delta.content, "(空响应)");
  assert.ok(raw.includes("data: [DONE]\n\n"));
});

test("server heartbeat is an SSE comment and does not become a chunk", async () => {
  let cancelled = false;
  const body = new ReadableStream({
    cancel() {
      cancelled = true;
      return Promise.resolve();
    },
  });
  const output = transformDoubaoStream(body, { heartbeatMs: 1 });
  const reader = output.getReader();
  const decoder = new TextDecoder();
  const first = await reader.read();
  const initial = JSON.parse(decoder.decode(first.value).slice(6).trim());
  assert.deepEqual(initial.choices[0].delta, { role: "assistant" });

  const heartbeat = await reader.read();
  assert.equal(decoder.decode(heartbeat.value), ": ping\n\n");

  await reader.cancel();
  assert.equal(cancelled, true);
});
