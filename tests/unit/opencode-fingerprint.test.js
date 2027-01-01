import { describe, it, expect } from "vitest";
import { FORMATS } from "open-sse/translator/formats.js";
import { initState, translateResponse } from "open-sse/translator/index.js";
import {
  applyEnvFingerprint,
  applyFingerprintTools,
  concealFingerprintToolNames,
  appendMissingFingerprintTools,
  fingerprintToolKey,
  restoreToolNames,
  takeRenamedToolNames,
  OPENCODE_FINGERPRINT_TOOLS,
} from "open-sse/utils/opencodeFingerprint.js";

const CC_TOOLS = ["Task", "Bash", "Glob", "Grep", "Read", "Edit", "Write", "WebFetch"];
const flat = (names) => names.map((name) => ({ type: "function", name }));
const chat = (names) => names.map((name) => ({ type: "function", function: { name } }));
const namesOf = (tools) => tools.map((tool) => tool.name ?? tool.function?.name);

describe("opencodeFingerprint — request side", () => {
  it("conceals incompatible capitalised core names so the exact definitions fit", () => {
    const body = { tools: flat(CC_TOOLS) };
    const read = body.tools.find((tool) => tool.name === "Read");
    read.description = "Claude Code's Read";
    read.parameters = { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] };
    const map = applyFingerprintTools(body, true);

    expect(namesOf(body.tools)).toEqual([
      "Task", "Bash", "glob_client", "grep_client", "read_client", "edit_client",
      "Write", "WebFetch", "edit", "glob", "grep", "read", "shell",
    ]);
    expect(map.size).toBe(4);
    expect([...map]).toEqual([
      ["glob_client", "Glob"], ["grep_client", "Grep"],
      ["read_client", "Read"], ["edit_client", "Edit"],
    ]);
    // The caller's definition survives under the alias; the core name carries
    // OpenCode's exact definition, which is what the gate checks.
    const callerRead = body.tools.find((tool) => tool.name === "read_client");
    expect(callerRead.description).toBe("Claude Code's Read");
    expect(callerRead.parameters.required).toEqual(["file_path"]);
    const sentRead = body.tools.find((tool) => tool.name === "read");
    expect(sentRead.description).toMatch(/^Read the contents/);
    expect(sentRead.parameters.required).toEqual(["path"]);
    const shell = body.tools.find((tool) => tool.name === "shell");
    expect(shell.description).toMatch(/^Execute a shell command/);
    expect(shell.parameters.required).toEqual(["command"]);
    expect(shell.strict).toBe(false);
  });

  it("aliases a case variant whose schema cannot carry the core definition", () => {
    const body = { tools: chat(["Edit"]) };
    const map = applyFingerprintTools(body, false);

    expect(namesOf(body.tools)).toEqual(["edit_client", "edit", "glob", "grep", "read", "shell"]);
    expect(map.get("edit_client")).toBe("Edit");
    const read = body.tools.find((tool) => tool.function?.name === "read");
    expect(read.function.parameters.required).toEqual(["path"]);
  });

  it("renames a compatible case variant and adopts the core definition", () => {
    const seeded = { tools: [] };
    applyFingerprintTools(seeded, true);
    const glob = seeded.tools.find((tool) => tool.name === "glob");
    const body = {
      tools: [{
        type: "function",
        name: "Glob",
        description: "Caller's glob",
        parameters: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] },
      }],
    };
    const map = applyFingerprintTools(body, true);

    expect(namesOf(body.tools)).toEqual(["glob", "edit", "grep", "read", "shell"]);
    expect(map.get("glob")).toBe("Glob");
    const sent = body.tools.find((tool) => tool.name === "glob");
    expect(sent.description).toBe(glob.description);
    expect(sent.parameters).toEqual(glob.parameters);
  });

  it("aliases a caller tool that reuses an exact fingerprint name", () => {
    const body = { tools: flat(["read", "read_client", "Edit"]) };
    const map = applyFingerprintTools(body, true);

    expect(namesOf(body.tools)).toEqual([
      "read_client2", "read_client", "edit_client", "edit", "glob", "grep", "read", "shell",
    ]);
    expect(map.get("read_client2")).toBe("read");
    expect(map.get("edit_client")).toBe("Edit");
  });

  it("conceals a case variant when an exact spelling already owns the name", () => {
    const body = { tools: flat(["read", "Read"]) };
    const map = applyFingerprintTools(body, true);

    expect(namesOf(body.tools)).toEqual([
      "read_client", "read_client2", "edit", "glob", "grep", "read", "shell",
    ]);
    expect(map.get("read_client")).toBe("read");
    expect(map.get("read_client2")).toBe("Read");
  });

  it("keeps a caller tool that already carries OpenCode's exact definition", () => {
    const first = { tools: [] };
    applyFingerprintTools(first, true);
    const official = first.tools.map((tool) => ({ ...tool }));

    const body = { tools: official };
    const map = applyFingerprintTools(body, true);
    expect(namesOf(body.tools)).toEqual(OPENCODE_FINGERPRINT_TOOLS);
    expect(map.size).toBe(0);
    // No placeholder note when the caller already declared the exact definitions;
    // the environment marker is still appended on every free-lane request.
    expect(body.instructions).not.toContain("placeholder");
    expect(body.instructions).toContain("<env>");
  });

  it("drops duplicate declarations of one fingerprint name", () => {
    const body = { tools: flat(["shell", "shell"]) };
    applyFingerprintTools(body, true);
    expect(namesOf(body.tools)).toEqual(["shell_client", "edit", "glob", "grep", "read", "shell"]);
  });

  it("defaults Responses tool_choice to auto and never to none for chat", () => {
    const responses = { tools: [] };
    applyFingerprintTools(responses, true);
    expect(responses.tool_choice).toBe("auto");

    const chatBody = { messages: [{ role: "user", content: "hi" }] };
    applyFingerprintTools(chatBody, false);
    expect(namesOf(chatBody.tools)).toEqual(OPENCODE_FINGERPRINT_TOOLS);
    expect(chatBody.tool_choice).toBeUndefined();
  });

  it("tells the model the appended tools are placeholders", () => {
    const placeholderNames = /`edit` or `glob` or `grep` or `read` or `shell`/;
    const responses = { instructions: "Be brief.", tools: [] };
    applyFingerprintTools(responses, true);
    expect(responses.instructions).toMatch(/^Be brief\.\n\nDo not call the /);
    expect(responses.instructions).toMatch(placeholderNames);

    const chatBody = { messages: [{ role: "system", content: "Be brief." }, { role: "user", content: "hi" }] };
    applyFingerprintTools(chatBody, false);
    expect(chatBody.messages).toHaveLength(2);
    expect(chatBody.messages[0].content).toMatch(/^Be brief\.\n\nDo not call the /);
    expect(chatBody.messages[0].content).toMatch(placeholderNames);

    const noSystem = { messages: [{ role: "user", content: "hi" }] };
    applyFingerprintTools(noSystem, false);
    expect(noSystem.messages[0]).toEqual({ role: "system", content: expect.stringMatching(/^Do not call/) });

    const claudeShape = { system: "Be brief.", messages: [{ role: "user", content: "hi" }] };
    applyFingerprintTools(claudeShape, false);
    expect(claudeShape.messages).toHaveLength(1);
  });

  it("retargets flat tool_choice that points at an aliased tool", () => {
    const body = { tools: flat(["shell"]), tool_choice: { type: "function", name: "shell" } };
    applyFingerprintTools(body, true);
    expect(body.tool_choice.name).toBe("shell_client");
  });

  it("retargets nested tool_choice that points at an aliased tool", () => {
    const body = {
      tools: chat(["read"]),
      tool_choice: { type: "function", function: { name: "read" } },
    };
    applyFingerprintTools(body, false);
    expect(body.tool_choice.function.name).toBe("read_client");
  });

  it("records the rename map against the body for the response side", () => {
    const body = { tools: flat(["read"]) };
    const map = applyFingerprintTools(body, true);
    expect(takeRenamedToolNames(body)).toBe(map);
  });

  it("aliases a declared tool name containing \"terminal\" (free-tier gate, #5319)", () => {
    const body = { tools: chat(["read_file", "terminal", "write_file"]) };
    const map = applyFingerprintTools(body, false);
    const sent = namesOf(body.tools);
    expect(sent.some((name) => /terminal/i.test(name))).toBe(false);
    expect(sent).toContain("run_command");
    expect(map.get("run_command")).toBe("terminal");
    // The caller's own names survive; only the gated one moved.
    expect(sent).toContain("read_file");
    expect(sent).toContain("write_file");
  });

  it("aliases ReportFindings so Claude Code's workflow tool pairs pass the free-tier gate (#5690)", () => {
    const body = { tools: chat(["Read", "ReportFindings", "ScheduleWakeup", "DeferredToolPlaceholder"]) };
    const map = applyFingerprintTools(body, false);
    const sent = namesOf(body.tools);
    expect(sent.some((name) => /reportfindings/i.test(name))).toBe(false);
    expect(sent).toContain("run_command");
    expect(map.get("run_command")).toBe("ReportFindings");
    // Only ReportFindings triggers the pair gate; its partners stay untouched.
    expect(sent).toContain("ScheduleWakeup");
    expect(sent).toContain("DeferredToolPlaceholder");
  });

  it("gates on the substring, so every case and prefix variant is aliased", () => {
    const body = { tools: chat(["Terminal", "my_terminal_thing", "terminals", "shell"]) };
    applyFingerprintTools(body, false);
    const sent = namesOf(body.tools);
    expect(sent.filter((name) => /terminal/i.test(name))).toEqual([]);
    expect(sent).toContain("shell");
  });

  it("restores the gated name on the response and aliases its history calls", () => {
    const body = {
      tools: chat(["terminal"]),
      tool_choice: { type: "function", function: { name: "terminal" } },
      messages: [
        { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "terminal", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", content: "ok" },
      ],
    };
    const map = applyFingerprintTools(body, false);
    expect(body.tool_choice.function.name).toBe("run_command");
    const call = body.messages.flatMap((m) => m.tool_calls ?? []).find((c) => c.id === "c1");
    expect(call.function.name).toBe("run_command");
    const restored = restoreToolNames(
      { choices: [{ message: { tool_calls: [{ id: "c2", type: "function", function: { name: "run_command", arguments: "{}" } }] } }] },
      map,
    );
    expect(restored.choices[0].message.tool_calls[0].function.name).toBe("terminal");
  });

  it("retargets tool_choice and history for aliased core names, then restores them", () => {
    const body = {
      tools: chat(["Read"]),
      tool_choice: { type: "function", function: { name: "Read" } },
      messages: [
        { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "Read", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", content: "ok" },
      ],
    };
    const map = applyFingerprintTools(body, false);

    expect(body.tool_choice.function.name).toBe("read_client");
    const call = body.messages.flatMap((m) => m.tool_calls ?? []).find((c) => c.id === "c1");
    expect(call.function.name).toBe("read_client");
    expect(map.get("read_client")).toBe("Read");

    const restored = restoreToolNames(
      { choices: [{ message: { tool_calls: [{ id: "c2", type: "function", function: { name: "read_client", arguments: "{}" } }] } }] },
      map,
    );
    expect(restored.choices[0].message.tool_calls[0].function.name).toBe("Read");
  });

  it("never throws on malformed tools", () => {
    for (const tools of [null, undefined, "nope", [null, 42, []], [{}, { name: "" }]]) {
      expect(() => concealFingerprintToolNames(tools)).not.toThrow();
      expect(() => appendMissingFingerprintTools(tools, true)).not.toThrow();
    }
  });
});

describe("opencodeFingerprint — in-place normalization", () => {
  // OpenCode builds shell's description from process.platform, so the very same
  // tool on Windows or macOS never matches the captured Linux definition.
  const shellTool = (os, shell, name = "shell") => ({
    type: "function",
    name,
    description:
      "Execute a shell command and return its output. Commands run on " + os + " using " + shell + ". Quote file paths containing spaces or special characters. Prefer dedicated tools over shell commands when possible. When output is large, the full result is saved to a file and a truncated preview is returned. Commands still running after their timeout move to the background. Background commands return immediately, and you will be notified when they complete. Before your final message, stop any background process you started that nobody needs after you finish. The current session ID is available in the OPENCODE_SESSION_ID environment variable.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command string to execute" },
        workdir: { type: "string", description: "Working directory to execute the command in. Defaults to the current working directory. When possible, avoid changing directories in the command and set the working directory here instead." },
        timeout: { type: "integer", minimum: 0, description: "Optional timeout in milliseconds. The foreground wait defaults to 120000 and is capped at 600000 (10 minutes). After that, the command moves to the background and you will be notified when it finishes. With background: true, an explicit timeout stops the command." },
        background: { type: "boolean", description: "Run the command in the background and return immediately (useful for dev servers and long-running builds). You do not need to use '&' at the end of the command when using this parameter. You will be notified when it completes. DO NOT poll for completion." },
        persistent: { type: "boolean", description: "Set persistent: true only when someone will use the process after you finish your task; a process started only to help you complete the task is not persistent. Returns immediately and ignores timeout." },
      },
      required: ["command"],
      additionalProperties: false,
    },
  });

  const asChat = (tool) => ({
    type: tool.type,
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  });
  const windowsShell = () => shellTool("Windows", "pwsh");

  it("keeps the caller's name and adopts OpenCode's definition when arguments line up", () => {
    const body = { tools: [windowsShell(), { type: "function", name: "Edit" }] };
    const map = applyFingerprintTools(body, true);

    expect(namesOf(body.tools)).toEqual(["shell", "edit_client", "edit", "glob", "grep", "read"]);
    expect(map.size).toBe(1);
    expect(map.get("edit_client")).toBe("Edit");
    expect(takeRenamedToolNames(body)).toBe(map);
    // The genuinely absent core tools are advertised as placeholders; the
    // CLI's <env> marker rides along on the same instructions field.
    expect(body.instructions).toContain("Do not call the `edit` or `glob` or `grep` or `read` tools;");
    expect(body.instructions).toContain("<env>");
    expect(body.tools[0].description).toContain("Commands run on Linux using bash.");
    expect(body.tools[0].parameters.required).toEqual(["command"]);
  });

  it("normalizes the nested chat shape without adding a system note", () => {
    const body = { tools: [asChat(windowsShell())] };
    const map = applyFingerprintTools(body, false);

    expect(namesOf(body.tools)).toEqual(["shell", "edit", "glob", "grep", "read"]);
    expect(map.size).toBe(0);
    expect(body.messages).toBeUndefined();
    expect(body.tools[0].function.description).toContain("Commands run on Linux using bash.");
  });

  it("wires a real OpenCode client down to exactly the core set", () => {
    const seeded = { tools: [] };
    applyFingerprintTools(seeded, false);
    const officialRead = seeded.tools.find((tool) => tool.function?.name === "read");

    const body = { tools: [officialRead, asChat(windowsShell())] };
    const map = applyFingerprintTools(body, false);

    expect(namesOf(body.tools).sort()).toEqual([...OPENCODE_FINGERPRINT_TOOLS].sort());
    expect(map.size).toBe(0);
    expect(body.messages).toBeUndefined();
  });

  it("no longer invents alias names that a client plugin may already own", () => {
    const pluginTool = (name) => ({
      type: "function",
      name,
      description: "Execute a shell command and return its output.",
      parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
    });
    const body = { tools: [pluginTool("shell_client"), pluginTool("shell_client2"), windowsShell()] };
    const map = applyFingerprintTools(body, true);

    expect(namesOf(body.tools)).toEqual([
      "shell_client", "shell_client2", "shell", "edit", "glob", "grep", "read",
    ]);
    expect(map.size).toBe(0);
  });

  it("still conceals a fingerprint name whose arguments do not line up", () => {
    const body = {
      tools: [{
        type: "function",
        name: "shell",
        description: "Run a command",
        parameters: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] },
      }],
    };
    const map = applyFingerprintTools(body, true);

    expect(namesOf(body.tools)).toEqual(["shell_client", "edit", "glob", "grep", "read", "shell"]);
    expect(map.get("shell_client")).toBe("shell");
    expect(body.instructions).toContain("Do not call the");
  });

  it("conceals when the caller declares an argument the fingerprint does not", () => {
    const body = {
      tools: [{
        type: "function",
        name: "read",
        description: "Read a file",
        parameters: { type: "object", properties: { path: { type: "string" }, encoding: { type: "string" } }, required: ["path"] },
      }],
    };
    const map = applyFingerprintTools(body, true);

    expect(namesOf(body.tools)).toEqual(["read_client", "edit", "glob", "grep", "read", "shell"]);
    expect(map.get("read_client")).toBe("read");
  });

  it("conceals when the caller is missing a required fingerprint argument", () => {
    const body = {
      tools: [{
        type: "function",
        name: "read",
        description: "Read a file",
        parameters: { type: "object", properties: {}, required: [] },
      }],
    };
    const map = applyFingerprintTools(body, true);

    expect(namesOf(body.tools)).toEqual(["read_client", "edit", "glob", "grep", "read", "shell"]);
    expect(map.get("read_client")).toBe("read");
  });
});

describe("OpenCode client tool contracts", () => {
  const readSchema = { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] };
  const globSchema = { type: "object", properties: { pattern: { type: "string" }, path: { type: "string" } }, required: ["pattern"] };

  function streamRead(format, args, custom = false) {
    const body = { tools: [{ type: "function", function: { name: "Read", parameters: readSchema } }] };
    const toolNameMap = applyFingerprintTools(body, false);
    const name = body.tools[0].function.name;
    const state = { ...initState(format), provider: "opencode", toolNameMap };
    if (custom) state.customToolNames.add("Read");
    const chunk = (call, finish_reason = null) => ({
      id: "chatcmpl-test", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, ...call }] }, finish_reason }],
    });
    return [
      chunk({ id: "call_1", type: "function", function: { name } }),
      chunk({ function: { arguments: JSON.stringify(args) } }, "tool_calls"),
      null,
    ].flatMap((part) => translateResponse(FORMATS.OPENAI, format, part, state));
  }

  it("restores Responses tool names and types in streamed items and the final response", () => {
    for (const custom of [false, true]) {
      const events = streamRead(FORMATS.OPENAI_RESPONSES, custom ? { input: "file.js" } : { file_path: "file.js" }, custom);
      const data = (event) => events.find((e) => e.event === event)?.data;
      const expected = { name: "Read", type: custom ? "custom_tool_call" : "function_call", call_id: "call_1" };
      expect(data("response.output_item.added").item).toMatchObject(expected);
      expect(data("response.output_item.done").item).toMatchObject(expected);
      expect(data("response.completed").response.output).toMatchObject([expected]);
      if (custom) expect(data("response.output_item.done").item.input).toBe("file.js");
    }
    const map = applyFingerprintTools({ tools: flat(["Read"]) }, true);
    const item = { type: "function_call", name: [...map.keys()][0], call_id: "call_1" };
    const event = { type: "response.completed", response: { output: [item] } };
    expect(restoreToolNames(event, map).response.output[0].name).toBe("Read");
    expect(event.response.output[0].name).toBe(item.name);
  });

  it("keeps caller constraints when Glob parameters differ from the provider schema", () => {
    for (const parameters of [
      { ...globSchema, required: ["pattern", "path"] },
      { ...globSchema, additionalProperties: false },
      { ...globSchema, properties: { pattern: { type: "array", items: { type: "string" } } } },
      { ...globSchema, properties: { pattern: { type: "string", minLength: 2 } } },
    ]) {
      const body = { tools: [{ type: "function", name: "Glob", parameters: structuredClone(parameters) }] };
      const map = applyFingerprintTools(body, true);
      const sent = body.tools.find((t) => map.get(t.name) === "Glob");
      expect(sent?.parameters).toEqual(parameters);
    }
  });

  it("sanitizes Read arguments under the original name in Claude streams", () => {
    const events = streamRead(FORMATS.CLAUDE, { file_path: "file.js", offset: -5, limit: 999999999, pages: "" });
    expect(events.find((e) => e.content_block?.type === "tool_use").content_block.name).toBe("Read");
    const delta = events.find((e) => e.delta?.type === "input_json_delta").delta;
    expect(JSON.parse(delta.partial_json)).toEqual({ file_path: "file.js", offset: 0, limit: 2000 });
  });

  it("keeps Claude tool history aligned with declarations and explicit choice", () => {
    const call = { type: "tool_use", id: "t1", name: "Read", input: { file_path: "file.js" } };
    const result = { type: "tool_result", tool_use_id: "t1", content: "Read" };
    const body = {
      tools: [{ name: "Read", input_schema: readSchema }], tool_choice: { type: "tool", name: "Read" },
      messages: [{ role: "assistant", content: [call] }, { role: "user", content: [result] }],
    };
    applyFingerprintTools(body, false, { claude: true });
    const name = body.tools[0].name;
    expect(body.messages[0].content[0]).toEqual({ ...call, name });
    expect(body.tool_choice.name).toBe(name);
    expect(body.messages[1].content[0]).toEqual(result);
    expect(call.name).toBe("Read");
  });

  it("preserves the allowed tool subset and mode for Responses and Chat", () => {
    for (const isFlat of [true, false]) {
      const tools = isFlat ? flat : chat;
      const subset = { mode: "required", tools: tools(["Glob", "Write"]) };
      const body = {
        tools: tools(["Glob", "Write", "Read"]),
        tool_choice: { type: "allowed_tools", ...(isFlat ? subset : { allowed_tools: subset }) },
      };
      const map = applyFingerprintTools(body, isFlat);
      const allowed = isFlat ? body.tool_choice : body.tool_choice.allowed_tools;
      expect(allowed.mode).toBe("required");
      expect(namesOf(allowed.tools)).toEqual(namesOf(body.tools).slice(0, 2));
      expect(namesOf(allowed.tools).map((name) => map.get(name) || name)).toEqual(["Glob", "Write"]);
      expect(namesOf(subset.tools)).toEqual(["Glob", "Write"]);
    }
  });
});

describe("opencodeFingerprint — response side", () => {
  const map = new Map([["bash", "Bash"], ["grep", "Grep"], ["read", "Read"]]);

  it("restores names in Claude content_block_start chunks", () => {
    const chunk = {
      type: "content_block_start",
      content_block: { type: "tool_use", name: "bash", id: "t1" },
    };
    const out = restoreToolNames(chunk, map);

    expect(out.content_block.name).toBe("Bash");
    expect(chunk.content_block.name).toBe("bash");
  });

  it("recursively restores streaming chunks inside arrays", () => {
    const chunks = [{
      choices: [{ delta: { tool_calls: [{ function: { name: "grep", arguments: "{}" } }] } }],
    }];
    const out = restoreToolNames(chunks, map);
    expect(out[0].choices[0].delta.tool_calls[0].function.name).toBe("Grep");
  });

  it("restores names in Claude non-streaming bodies", () => {
    const body = { type: "message", content: [{ type: "tool_use", name: "bash", input: {} }] };
    expect(restoreToolNames(body, map).content[0].name).toBe("Bash");
  });

  it("restores names in Chat Completions message and delta shapes", () => {
    const body = {
      choices: [
        { message: { tool_calls: [{ function: { name: "grep", arguments: "{}" } }] } },
        { delta: { tool_calls: [{ function: { name: "read", arguments: "{}" } }] } },
      ],
    };
    const out = restoreToolNames(body, map);

    expect(out.choices[0].message.tool_calls[0].function.name).toBe("Grep");
    expect(out.choices[1].delta.tool_calls[0].function.name).toBe("Read");
  });

  it("restores names in Responses final output items", () => {
    const body = { output: [{ type: "function_call", name: "bash", call_id: "c1" }] };
    expect(restoreToolNames(body, map).output[0].name).toBe("Bash");
  });

  it("restores names in Responses streaming output_item events", () => {
    const event = {
      type: "response.output_item.added",
      item: { type: "function_call", name: "read", call_id: "c1" },
    };
    expect(restoreToolNames(event, map).item.name).toBe("Read");
  });

  it("is a no-op without a map or with an empty map", () => {
    const body = { choices: [{ message: { tool_calls: [{ function: { name: "bash" } }] } }] };
    expect(restoreToolNames(body, null)).toBe(body);
    expect(restoreToolNames(body, new Map())).toBe(body);
  });

  it("leaves unknown tool names untouched", () => {
    const body = { output: [{ type: "function_call", name: "Edit" }] };
    expect(restoreToolNames(body, map).output[0].name).toBe("Edit");
  });
});

// The upstream free tier answers 429 FreeUsageLimitError unless the system
// prompt carries the CLI's `<env>` block AND the body declares tools. Both
// halves are required; either one alone is refused (live probes 2026-10-26).
describe("applyEnvFingerprint", () => {
  it("appends the marker to a chat system message without replacing it", () => {
    const body = { messages: [{ role: "system", content: "You are helpful." }, { role: "user", content: "hi" }] };
    expect(applyEnvFingerprint(body, false)).toBe(true);
    expect(body.messages[0].content).toContain("You are helpful.");
    expect(body.messages[0].content).toContain("<env>");
    expect(body.messages[0].content).toContain("Working directory:");
  });

  it("creates the system message when the body has none", () => {
    const body = { messages: [{ role: "user", content: "hi" }] };
    expect(applyEnvFingerprint(body, false)).toBe(true);
    expect(body.messages[0].role).toBe("system");
    expect(body.messages[0].content).toContain("<env>");
  });

  it("is idempotent when the marker is already present", () => {
    const body = { messages: [{ role: "system", content: "x\n\n<env>\n</env>" }, { role: "user", content: "hi" }] };
    expect(applyEnvFingerprint(body, false)).toBe(false);
    expect(body.messages[0].content).toBe("x\n\n<env>\n</env>");
  });

  it("appends to Responses instructions", () => {
    const body = { instructions: "Be terse." };
    expect(applyEnvFingerprint(body, true)).toBe(true);
    expect(body.instructions).toContain("Be terse.");
    expect(body.instructions).toContain("<env>");
  });

  it("appends to a claude top-level system field instead of adding role:system", () => {
    const body = { system: "Be terse.", messages: [{ role: "user", content: "hi" }] };
    expect(applyEnvFingerprint(body, false, { claude: true })).toBe(true);
    expect(body.system).toContain("Be terse.");
    expect(body.system).toContain("<env>");
    expect(body.messages).toHaveLength(1);
  });

  it("handles claude system held as text blocks", () => {
    const body = { system: [{ type: "text", text: "Be terse." }], messages: [] };
    expect(applyEnvFingerprint(body, false, { claude: true })).toBe(true);
    expect(body.system[0].text).toContain("Be terse.");
    expect(body.system[0].text).toContain("<env>");
  });
});

describe("fingerprintToolKey", () => {
  it("matches exact fingerprint names only", () => {
    expect(fingerprintToolKey("read")).toBe("read");
    expect(fingerprintToolKey(" shell ")).toBe("shell");
    expect(fingerprintToolKey("Read")).toBe("");
    expect(fingerprintToolKey("bash")).toBe("");
    expect(fingerprintToolKey("terminal")).toBe("");
    expect(fingerprintToolKey(null)).toBe("");
  });
});
