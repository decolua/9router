import assert from "node:assert/strict";
import { test } from "vitest";

import {
  buildDoubaoBody,
  buildDoubaoUrl,
  extractText,
  toDoubaoReasoningEffort,
} from "../../open-sse/utils/doubaoRequest.js";

const identity = {
  webId: "7600000000000000001",
  deviceId: "7000000000000001",
  teaUuid: "7000000000000001",
  fp: "verify_abcdefgh_abcd_abcd_abcd_abcdefghijkl",
  ttwid: "1%7Cabc",
  country: "CN",
};

test("builds the web-track query the browser session is accepted on", () => {
  const url = new URL(buildDoubaoUrl(identity, { tzName: "Asia/Shanghai" }));
  assert.equal(url.origin + url.pathname, "https://www.doubao.com/chat/completion");
  assert.equal(url.searchParams.get("aid"), "497858");
  assert.equal(url.searchParams.get("real_aid"), "497858");
  assert.equal(url.searchParams.get("device_platform"), "web");
  assert.equal(url.searchParams.get("doubao_device_platform"), "web");
  assert.equal(url.searchParams.get("web_platform"), "browser");
  assert.equal(url.searchParams.get("version_code"), "20800");
  assert.equal(url.searchParams.get("use-olympus-account"), "1");
  assert.equal(url.searchParams.get("samantha_web"), "1");
  assert.equal(url.searchParams.get("device_id"), identity.deviceId);
  assert.equal(url.searchParams.get("tea_uuid"), identity.teaUuid);
  assert.equal(url.searchParams.get("web_id"), identity.webId);
  assert.equal(url.searchParams.get("fp"), identity.fp);
  assert.equal(url.searchParams.get("ttwid"), identity.ttwid);
  assert.equal(url.searchParams.get("tz_name"), "Asia/Shanghai");
  assert.equal(url.searchParams.get("region"), "CN");
  assert.equal(url.searchParams.get("sys_region"), "CN");
  assert.equal(url.searchParams.has("a_bogus"), false);
  assert.equal(url.searchParams.has("pc_version"), false);
});

test("omits optional identity params instead of sending placeholders", () => {
  const url = new URL(buildDoubaoUrl({ webId: "76", deviceId: "70" }));
  assert.equal(url.searchParams.has("fp"), false);
  assert.equal(url.searchParams.has("ttwid"), false);
  assert.equal(url.searchParams.has("region"), false);
  assert.equal(url.searchParams.get("tea_uuid"), "70");
  assert.ok(url.searchParams.get("tz_name"));
});

test("flattens history and places the last user text at the end", () => {
  const body = buildDoubaoBody({
    messages: [
      { role: "system", content: "be brief" },
      { role: "user", content: "first" },
      { role: "assistant", content: [{ type: "text", text: "answer" }] },
      { role: "user", content: "second" },
    ],
    modelItemKey: "person-new-model-261201",
    reasoningEffort: "high",
  });

  const text = body.messages[0].content_block[0].content.text_block.text;
  assert.equal(text, "system：be brief\n用户：first\n助手：answer\n用户：second");
  assert.equal(body.client_meta.bot_id, "7338286299411103781");
  assert.equal(body.client_meta.last_message_index, 0);
  assert.equal(body.option.conversation_init_ext.model_item_key, "person-new-model-261201");
  assert.equal(body.option.conversation_init_ext.reasoning_effort, "5");
  assert.equal(body.option.conversation_init_ext.agent_task_param, undefined);
  assert.equal(body.option.model_config.reasoning_effort, 5);
  assert.equal(body.option.model_config.model_extra_params.memory_profile, "256k");
  assert.equal(body.option.model_config.model_extra_params.total_window_size, "256000");
  assert.equal(body.option.agent_mode, 1);
  assert.equal(body.option.conversation_mode, 2);
  assert.equal(body.option.need_deep_think, 10001);
  assert.equal(body.option.need_create_conversation, true);
  assert.equal(body.option.conversation_init_ext.mode_id, "3");
  assert.equal(body.option.aggregate_params.model_item_key, "person-new-model-261201");
  assert.equal(body.option.aggregate_params.agent_mode, "1");
  assert.equal(body.option.support_lazy_fetch_stream, false);
  assert.equal(body.option.sse_recv_event_options.support_chunk_delta, true);
  assert.equal(body.option.general_task_param, undefined);
  assert.equal(body.option.ext.general_task_param, undefined);
  assert.equal(body.option.ext.use_deep_think, "10001");
  assert.deepEqual(body.chat_ability, {});
  assert.deepEqual(body.user_context, []);
});

test("uses the per-model item id for deep-think selection", () => {
  const body = buildDoubaoBody({
    messages: [{ role: "user", content: "hello" }],
    modelItemKey: "9",
    itemId: 9,
    defaultLevel: 8,
    reasoningEffort: undefined,
  });
  assert.equal(body.option.need_deep_think, 9);
  assert.equal(body.option.ext.use_deep_think, "9");
  assert.equal(body.option.conversation_init_ext.reasoning_effort, "8");
  assert.equal(body.option.model_config.reasoning_effort, 8);
});

test("extracts string and text-array content only", () => {
  assert.equal(extractText("hello"), "hello");
  assert.equal(extractText([{ type: "text", text: "a" }, { type: "image_url", image_url: {} }, { type: "text", text: "b" }]), "ab");
  assert.equal(extractText(null), "");
});

test("rejects requests without non-empty user text", () => {
  assert.throws(
    () => buildDoubaoBody({ messages: [{ role: "assistant", content: "x" }], modelItemKey: "9" }),
    (error) => error.code === "DOUBAO_INVALID_REQUEST"
  );
  assert.throws(
    () => buildDoubaoBody({ messages: [{ role: "user", content: "   " }], modelItemKey: "9" }),
    (error) => error.code === "DOUBAO_INVALID_REQUEST"
  );
});

test("maps effort names to the upstream 3-8 levels", () => {
  const cases = [
    ["none", 3], ["minimal", 3],
    ["low", 3], ["3", 3],
    ["medium", 4], ["4", 4],
    ["high", 5], ["5", 5],
    ["xhigh", 6], ["6", 6],
    ["max", 7], ["7", 7], ["auto", 8], ["8", 8],
    [undefined, 5], ["unknown", 5], [-3, 5], [99, 5],
  ];
  for (const [input, expected] of cases) assert.equal(toDoubaoReasoningEffort(input), expected);
  assert.equal(toDoubaoReasoningEffort("high", 8), 5);
  assert.equal(toDoubaoReasoningEffort(undefined, 8), 8);
});

test("maps inherited object-property names to the fallback effort", () => {
  for (const input of ["constructor", "toString", "__proto__", "valueOf", "hasOwnProperty"]) {
    assert.equal(toDoubaoReasoningEffort(input), 5, input);
  }
});

test("rejects invalid body request objects with a coded error", () => {
  const invalidInputs = [undefined, null, [], "request", 42];
  for (const input of invalidInputs) {
    assert.throws(
      () => buildDoubaoBody(input),
      (error) => error instanceof Error && error.code === "DOUBAO_INVALID_REQUEST"
    );
  }
});

test("rejects a missing or invalid model item key with a coded error", () => {
  for (const modelItemKey of [undefined, null, "", "   ", 42, {}, []]) {
    assert.throws(
      () => buildDoubaoBody({ messages: [{ role: "user", content: "hello" }], modelItemKey }),
      (error) => error instanceof Error && error.code === "DOUBAO_INVALID_REQUEST"
    );
  }
});

test("rejects URL identities without the server-issued device ids", () => {
  const invalidInputs = [undefined, null, [], "identity", 42];
  for (const field of ["deviceId", "webId"]) {
    for (const value of [undefined, null, "", "   ", 42, {}, []]) {
      invalidInputs.push({ ...identity, [field]: value });
    }
    const missingField = { ...identity };
    delete missingField[field];
    invalidInputs.push(missingField);
  }
  for (const input of invalidInputs) {
    assert.throws(
      () => buildDoubaoUrl(input),
      (error) => error instanceof Error && error.code === "DOUBAO_INVALID_REQUEST"
    );
  }
});
