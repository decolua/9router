import "../translator/registerAll.js";
import { describe, expect, it } from "vitest";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { translateRequest } from "../../open-sse/translator/index.js";
import { anchorClaudeCache } from "../../open-sse/translator/formats/claude.js";

const short = { type: "ephemeral" };
const long = { type: "ephemeral", ttl: "1h" };
const model = "claude-sonnet-4-5";
const text = (text) => ({ type: "text", text });

function request() {
  return {
    messages: [
      { role: "system", content: [text("You are an agent.")] },
      { role: "user", content: "Read the file." },
      { role: "assistant", content: "Reading.", tool_calls: [
        { id: "call_1", type: "function", function: { name: "read_file", arguments: "{}" } },
      ] },
      { role: "tool", tool_call_id: "call_1", content: [text("File contents.")] },
    ],
    tools: [{ type: "function", function: { name: "read_file", parameters: { type: "object" } } }],
  };
}

function cacheMarkers(body) {
  return [...body.tools, ...(body.system ?? []), ...body.messages.flatMap((msg) => msg.content)]
    .flatMap((block) => block.cache_control ? [block.cache_control] : []);
}

const translation = (from, body) => translateRequest(from, FORMATS.CLAUDE, model, body, false, null, "claude");

describe("OpenAI-to-Claude cache TTL", () => {
  it.each(["all client positions", "system text", "last tool", "tool output text"])("opts in from %s", (position) => {
    const body = request();
    if (position === "all client positions" || position === "system text") body.messages[0].content[0].cache_control = long;
    if (position === "all client positions" || position === "last tool") body.tools[0].cache_control = long;
    if (position === "all client positions" || position === "tool output text") body.messages.at(-1).content[0].cache_control = long;
    const out = translation(FORMATS.OPENAI, body);
    expect(out.messages[1].content.at(-1).cache_control).toEqual(long);
    expect(cacheMarkers(out)).toEqual([long, long, long, short]);
  });

  it.each([undefined, short, { type: "ephemeral", ttl: "5m" }, { type: "other", ttl: "1h" }])("keeps the existing five-minute conversation markers for %j", (marker) => {
    const body = request();
    if (marker) body.messages.at(-1).content[0].cache_control = marker;
    const out = translation(FORMATS.OPENAI, body);
    expect(out.messages[1].content.at(-1).cache_control).toEqual(short);
    expect(cacheMarkers(out)).toEqual([long, long, short, short]);
  });

  it("keeps a 1h assistant anchor when a paused chat ends with a marked user message", () => {
    const body = request();
    delete body.messages[2].tool_calls;
    body.messages[3] = { role: "user", content: [{ ...text("Continue."), cache_control: long }] };
    const out = translation(FORMATS.OPENAI, body);
    expect(cacheMarkers(out)).toEqual([long, long, long]);
  });

  it("keeps 1h when the latest assistant turn contains only thinking", () => {
    const body = request();
    delete body.messages[2].tool_calls;
    body.messages[3] = { role: "user", content: "What next?" };
    body.messages.push(
      { role: "assistant", content: [{ type: "thinking", thinking: "Planning." }] },
      { role: "user", content: [{ ...text("Continue."), cache_control: long }] },
    );
    expect(cacheMarkers(translation(FORMATS.OPENAI, body))).toEqual([long, long, long]);
  });

  it.each(["message", "built-in tool", "neither"])("preserves client markers on retry: %s", (position) => {
    const body = request();
    body.tools.push({ type: "web_search_20250305", name: "web_search" });
    if (position === "message") body.messages[3].content[0].cache_control = long;
    if (position === "built-in tool") body.tools.at(-1).cache_control = long;
    const expected = position === "neither" ? short : long;
    for (let attempt = 0; attempt < 2; attempt++) {
      const out = translation(FORMATS.OPENAI, body);
      expect(cacheMarkers(out)).toEqual([long, long, expected, short]);
      expect(cacheMarkers(body)).toEqual(position === "neither" ? [] : [long]);
    }
  });

  it.each([
    ["translated", (body) => translation(FORMATS.CLAUDE, body)],
    ["passthrough", anchorClaudeCache],
  ])("leaves native Claude %s re-anchoring unchanged", (_path, run) => {
    const body = {
      model,
      system: [text("You are an agent.")],
      tools: [{ name: "read_file", input_schema: { type: "object" } }],
      messages: [
        { role: "user", content: [text("Read the file.")] },
        { role: "assistant", content: [{ ...text("Reading."), cache_control: long }] },
        { role: "user", content: [text("Continue.")] },
      ],
    };
    const out = run(body);
    expect(out.messages[1].content.at(-1).cache_control).toEqual(short);
    expect(cacheMarkers(out)).toEqual([long, long, short]);
  });
});
