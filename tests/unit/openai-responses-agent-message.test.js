import { describe, expect, it } from "vitest";
import { translateRequest } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import {
  convertResponsesApiFormat,
  OPAQUE_ENCRYPTED_CONTENT_PLACEHOLDER,
} from "../../open-sse/translator/formats/responsesApi.js";
import { openaiResponsesToOpenAIRequest } from "../../open-sse/translator/request/openai-responses.js";

const SAMPLE_FERNET =
  "gAAAAABpX9k2L8vR1mN4qT7wY0zA3cE6hJ9kL2mN5pQ8rS1tU4vW7xY0zA3bC6dE9fG2hI5jK8lM1nO4pQ7rS0tU3vW6xY9zA==";

function buildSubagentNewTaskRequest(payloadBlock, extraInput = []) {
  return {
    model: "gemini-4-hydrogen-high",
    instructions: "You are a helpful coding assistant.",
    input: [
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "# AGENTS.md instructions" }],
      },
      ...extraInput,
      {
        type: "agent_message",
        id: "amsg_01",
        author: "/root",
        recipient: "/root/audit_warwicksu",
        content: [
          {
            type: "input_text",
            text: "Message Type: NEW_TASK\nTask name: /root/audit_warwicksu\nSender: /root\nPayload:\n",
          },
          payloadBlock,
        ],
      },
    ],
  };
}

describe("Codex multi-agent v2 agent_message & encrypted_content translation", () => {
  it("preserves NEW_TASK header and plaintext encrypted_content across openai-responses → openai", () => {
    const req = buildSubagentNewTaskRequest({
      type: "encrypted_content",
      encrypted_content: "Audit the warwicksu event source and report missing fields.",
    });

    const out = openaiResponsesToOpenAIRequest("gemini-4-hydrogen-high", req, true, {});
    const userMsgs = out.messages.filter((m) => m.role === "user");
    expect(userMsgs).toHaveLength(2);
    expect(userMsgs[1].content).toEqual([
      {
        type: "text",
        text: "Message Type: NEW_TASK\nTask name: /root/audit_warwicksu\nSender: /root\nPayload:\n",
      },
      {
        type: "text",
        text: "Audit the warwicksu event source and report missing fields.",
      },
    ]);
  });

  it("keeps parity in convertResponsesApiFormat (responsesApi.js)", () => {
    const req = buildSubagentNewTaskRequest({
      type: "encrypted_content",
      encrypted_content: "Inspect sitebuilder crawler.",
    });

    const out = convertResponsesApiFormat(req);
    const userMsgs = out.messages.filter((m) => m.role === "user");
    expect(userMsgs).toHaveLength(2);
    expect(userMsgs[1].content.map((b) => b.text).join("")).toContain("Inspect sitebuilder crawler.");
  });

  it("delivers NEW_TASK + AGENTS.md merged into consecutive user parts for Antigravity and Vertex", () => {
    const req = buildSubagentNewTaskRequest({
      type: "encrypted_content",
      encrypted_content: "Audit warwicksu and return a JSON summary.",
    });

    const agBody = translateRequest(
      FORMATS.OPENAI_RESPONSES,
      FORMATS.ANTIGRAVITY,
      "gemini-4-hydrogen-high",
      req,
      true,
      {}
    );
    const agContents = agBody.request?.contents || agBody.contents;
    expect(agContents).toHaveLength(1);
    expect(agContents[0].role).toBe("user");
    const agText = agContents[0].parts.map((p) => p.text || "").join("\n");
    expect(agText).toContain("# AGENTS.md instructions");
    expect(agText).toContain("Message Type: NEW_TASK");
    expect(agText).toContain("Audit warwicksu and return a JSON summary.");

    const vxBody = translateRequest(
      FORMATS.OPENAI_RESPONSES,
      FORMATS.VERTEX,
      "gemini-4-hydrogen",
      req,
      true,
      {}
    );
    expect(vxBody.contents).toHaveLength(1);
    expect(vxBody.contents[0].role).toBe("user");
    const vxText = vxBody.contents[0].parts.map((p) => p.text || "").join("\n");
    expect(vxText).toContain("# AGENTS.md instructions");
    expect(vxText).toContain("Message Type: NEW_TASK");
    expect(vxText).toContain("Audit warwicksu and return a JSON summary.");
  });

  it("preserves FINAL_ANSWER agent_message sent from subagent back to Lead on Antigravity", () => {
    const req = {
      model: "gemini-4-neon-high",
      instructions: "You are Lead.",
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "Spawn audit worker" }] },
        { type: "function_call", call_id: "call_1", namespace: "collaboration", name: "spawn_agent", arguments: "{}" },
        { type: "function_call_output", call_id: "call_1", output: "{\"agent_id\":\"/root/audit_warwicksu\"}" },
        {
          type: "agent_message",
          id: "amsg_final",
          author: "/root/audit_warwicksu",
          recipient: "/root",
          content: [
            {
              type: "input_text",
              text: "Message Type: FINAL_ANSWER\nTask name: /root\nSender: /root/audit_warwicksu\nPayload:\nFound 2 missing date fields.",
            },
          ],
        },
      ],
    };

    const agBody = translateRequest(
      FORMATS.OPENAI_RESPONSES,
      FORMATS.ANTIGRAVITY,
      "gemini-4-neon-high",
      req,
      true,
      {}
    );
    const agContents = agBody.request?.contents || agBody.contents;
    const allText = agContents
      .flatMap((c) => c.parts || [])
      .map((p) => p.text || "")
      .join("\n");
    expect(allText).toContain("Message Type: FINAL_ANSWER");
    expect(allText).toContain("Found 2 missing date fields.");
  });

  it("replaces opaque Fernet encrypted_content from cross-provider OpenAI parents safely", () => {
    const req = buildSubagentNewTaskRequest({
      type: "encrypted_content",
      encrypted_content: SAMPLE_FERNET,
    });

    const out = openaiResponsesToOpenAIRequest("gemini-4-hydrogen-high", req, true, {});
    const taskMsg = out.messages.at(-1);
    expect(taskMsg.role).toBe("user");
    expect(taskMsg.content[1]).toEqual({
      type: "text",
      text: OPAQUE_ENCRYPTED_CONTENT_PLACEHOLDER,
    });
    expect(JSON.stringify(out)).not.toContain(SAMPLE_FERNET);
  });

  it("prepends Sender/Recipient header when agent_message omits one and skips empty agent_message", () => {
    const req = {
      model: "gemini-4-hydrogen-high",
      input: [
        {
          type: "agent_message",
          author: "/root",
          recipient: "/root/worker_1",
          content: [{ type: "encrypted_content", encrypted_content: "Do work X." }],
        },
        {
          type: "agent_message",
          author: "/root",
          recipient: "/root/worker_1",
          content: [{ type: "encrypted_content", encrypted_content: "" }],
        },
      ],
    };

    const out = openaiResponsesToOpenAIRequest("gemini-4-hydrogen-high", req, true, {});
    expect(out.messages).toHaveLength(1);
    expect(out.messages[0].content).toEqual([
      { type: "text", text: "Sender: /root\nRecipient: /root/worker_1\n" },
      { type: "text", text: "Do work X." },
    ]);
  });

  it("flushes pending assistant tool_calls and clears buffered reasoning before an agent_message", () => {
    const req = {
      model: "gemini-4-neon-high",
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "Start" }] },
        { type: "reasoning", summary: [{ type: "summary_text", text: "stale thought" }], encrypted_content: "stale_enc" },
        {
          type: "agent_message",
          author: "/root/w1",
          recipient: "/root",
          content: [{ type: "input_text", text: "Message Type: FINAL_ANSWER\nSender: /root/w1\nPayload:\nDone." }],
        },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "Acknowledged." }] },
      ],
    };

    const out = openaiResponsesToOpenAIRequest("gemini-4-neon-high", req, true, {});
    const assistant = out.messages.find((m) => m.role === "assistant");
    expect(assistant.reasoning_content).toBeUndefined();
    expect(assistant.encrypted_content).toBeUndefined();
  });
});
