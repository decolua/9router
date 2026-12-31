/**
 * Helpers for the OpenCode free-tier client fingerprint.
 *
 * Body-side gates mirrored here for OpenCode 2.7.0 (live probes from 2026-10-26 onward):
 *
 * - Tools: free-tier requests must declare OpenCode's own core tools
 *   (`edit`/`glob`/`grep`/`read`/`shell`); `read` and `shell` keep the exact
 *   descriptions and parameter schemas captured from v2.7.0 (stubbed
 *   descriptions, renamed schemas or tool_choice "none" are answered with 403
 *   FreeTierError). A tool that already uses an exact core name with a
 *   different definition adopts OpenCode's definition in place whenever its
 *   arguments can carry them; only a genuinely different schema travels under
 *   an alias, and the response side restores that caller's original name.
 * - Tool names: some declarations are refused with 429 FreeUsageLimitError —
 *   see GATED_TOOL_NAME_RE below, which also covers Claude Code's capitalised
 *   core names.
 * - System prompt: the CLI's `<env>` marker must be present. A request missing
 *   either half (marker or tools) answers 429 FreeUsageLimitError regardless of
 *   headers, UA or session shape; both halves together pass.
 *
 * Transport is a third gate and lives in services/opencodeTlsClient.js.
 */
import os from "node:os";
import path from "node:path";
import { CLAUDE_BLOCK, OPENAI_BLOCK, RESPONSES_ITEM, ROLE } from "../translator/schema/index.js";

/** Names required by the upstream free-tier gate. */
export const OPENCODE_FINGERPRINT_TOOLS = ["edit", "glob", "grep", "read", "shell"];

// Further purely textual gates on the same route, all answered with 429
// FreeUsageLimitError regardless of quota, IP, session or payload size, while
// the same body with the gated name changed answers normally:
// - a declared name containing "terminal" (case-insensitive substring, #5319);
// - `ReportFindings` together with either `ScheduleWakeup` or
//   `DeferredToolPlaceholder` (Claude Code's workflow tools, #5690). Renaming
//   ReportFindings clears both pairs, so one alias entry covers them;
// - Claude Code's capitalised core names (`Read`, `Edit`, `Glob`, `Grep`)
//   instead of OpenCode's lowercase ones (#5690). A variant whose parameters
//   can carry OpenCode's definition is rewritten to the lowercase name and
//   adopts that definition; an incompatible one (Claude's `file_path` vs
//   OpenCode's `path`) travels under an alias so the exact core definition can
//   be appended. Responses restore the caller's spelling either way.
// Only `tools[]` is inspected — history and system prompt are not — so the
// declaration travels under an alias and the caller's name is restored on the
// way back, like a fingerprint-name collision.
export const GATED_TOOL_NAME_RE = /terminal|reportfindings/i;
const GATED_TOOL_ALIAS = "run_command";

// The v2 core set. `read`, `edit`, `glob`, `grep` and `shell` are verbatim from
// the OpenCode 2.7.0 CLI; upstream compares description and parameters, so do
// not reword or reformat these.
const FINGERPRINT_TOOL_DEFINITIONS = {
  edit: {
    description: "Edit the contents of a file by finding and replacing exact text. When editing text from Read output, preserve the exact indentation (tabs or spaces) and omit the line-number prefix, such as `1: `. Never include the prefix in oldString or newString. Write line breaks as \\n; the file's existing CRLF or LF line endings are matched and preserved. To change line endings themselves, make oldString and newString differ only in \\r; that edit applies to the exact bytes. If there is no exact match, the edit retries while ignoring typographic quote, dash, and space variants, then trailing whitespace on each line. The edit fails if oldString is not found. By default, oldString must identify a UNIQUE location. Multiple matches FAIL unless replaceAll is true. Add more surrounding context to disambiguate, or set replaceAll to true to replace every occurrence. Use replaceAll when the change should apply to every occurrence, such as renaming a variable. Concurrent edits to the same file are serialized, so non-overlapping edits can run in parallel.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File to edit" },
        oldString: { type: "string", description: "Exact text to find and replace" },
        newString: { type: "string", description: "Text to replace oldString with (must differ from oldString)" },
        replaceAll: { type: "boolean", description: "Whether to replace every occurrence of oldString. When false, oldString must match exactly once. Defaults to false." },
      },
      required: ["path", "oldString", "newString"],
      additionalProperties: false,
    },
  },
  glob: {
    description: 'Search file paths using a glob pattern (examples: "**/*.ts", "src/**/*.tsx").',
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Glob pattern to match files against" },
        path: { type: "string", description: "Directory to search. Defaults to the current working directory." },
        hidden: { type: "boolean", description: "Include hidden files and directories (default: false)." },
        limit: { type: "integer", exclusiveMinimum: 0, description: "Maximum number of matching files to return (default: 100)" },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
  },
  grep: {
    description: "Search file contents using ripgrep's regular expression syntax or literal text matching. Use it to locate specific code, symbols, or text patterns, and narrow searches with `path` or `include`. Returns matching file paths, line numbers, and line previews.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", minLength: 1, description: "Regular expression or literal text to match in file contents." },
        path: { type: "string", description: "File or directory to search. Defaults to the current working directory." },
        include: { type: "string", description: 'Glob pattern to filter files (for example, "*.js" or "*.{ts,tsx}")' },
        literal: { type: "boolean", description: "Treat `pattern` as exact text instead of a regular expression (default: false). When true, alternation (`|`) and other regex operators are matched literally; omit `literal` for regex searches." },
        caseSensitive: { type: "boolean", description: "Use case-sensitive matching (default: true)." },
        limit: { type: "integer", exclusiveMinimum: 0, description: "Maximum number of matching lines to return (default: 100)" },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
  },
  read: {
    description: "Read the contents of a file or directory. Supports text files, images, and PDFs. Each text line is prefixed by its 1-based line number as <line>: <content>. The prefix is for reference and is not part of the file content. Directory entries are returned one per line. Use offset and limit to read large files or directories in sections. Prefer one larger read over many small slices, and use grep to find specific content in large files.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File or directory to read" },
        offset: { type: "integer", description: "The line or directory entry to start reading from (1-based)" },
        limit: { type: "integer", exclusiveMinimum: 0, description: "The maximum number of lines or directory entries to read (defaults to and capped at 2000)" },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  shell: {
    description: "Execute a shell command and return its output. Commands run on Linux using bash. Quote file paths containing spaces or special characters. Prefer dedicated tools over shell commands when possible. When output is large, the full result is saved to a file and a truncated preview is returned. Commands still running after their timeout move to the background. Background commands return immediately, and you will be notified when they complete. Before your final message, stop any background process you started that nobody needs after you finish. The current session ID is available in the OPENCODE_SESSION_ID environment variable.",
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
  },
};

// Request body -> names renamed for that request. transformRequest() mutates the
// same body object that chatCore passed into the executor, so a WeakMap keeps the
// mapping request-local without putting transport metadata on the wire.
const renamedToolNames = new WeakMap();

/** The fingerprint name when `name` is exactly one; "" otherwise. */
export function fingerprintToolKey(name) {
  const trimmed = String(name ?? "").trim();
  return OPENCODE_FINGERPRINT_TOOLS.includes(trimmed) ? trimmed : "";
}

/** The fingerprint name when `name` differs from one only by case; "" otherwise. */
function foldedFingerprintToolKey(name) {
  const folded = String(name ?? "").trim().toLowerCase();
  return OPENCODE_FINGERPRINT_TOOLS.includes(folded) ? folded : "";
}

/** Read a tool name from either flat ({name}) or chat ({function:{name}}) shape. */
function toolNameOf(tool) {
  if (!tool || typeof tool !== "object" || Array.isArray(tool)) return "";
  if (typeof tool.name === "string" && tool.name.trim()) return tool.name.trim();
  const fn = tool.function;
  if (fn && typeof fn === "object" && !Array.isArray(fn) && typeof fn.name === "string") {
    return fn.name.trim();
  }
  return "";
}

function chatFunctionOf(tool) {
  const fn = tool?.function;
  return fn && typeof fn === "object" && !Array.isArray(fn) ? fn : null;
}

/** True when `tool` already carries OpenCode's exact definition for `key`. */
function toolSchemaOf(tool, claude = false) {
  const fn = chatFunctionOf(tool);
  if (fn) return fn.parameters;
  if (claude || (tool && Object.hasOwn(tool, "input_schema"))) return tool?.input_schema;
  return tool?.parameters;
}

function isFingerprintDefinition(tool, key, claude = false) {
  const def = tool && (chatFunctionOf(tool) || tool);
  const want = FINGERPRINT_TOOL_DEFINITIONS[key];
  return !!def && def.description === want.description
    && JSON.stringify(toolSchemaOf(tool, claude)) === JSON.stringify(want.parameters);
}

function withToolName(tool, name) {
  const fn = chatFunctionOf(tool);
  return fn ? { ...tool, function: { ...fn, name } } : { ...tool, name };
}

/**
 * True when `tool` already speaks OpenCode's parameter names for `key`, so the
 * fingerprint definition can replace its own without hiding or adding an
 * argument the caller's handler expects.
 *
 * This is the common case, not an edge: OpenCode composes `shell`'s description
 * from `process.platform`, so the very same tool run on Windows reports
 * "Commands run on Windows using pwsh." while the captured definition says
 * "Commands run on Linux using bash." — a two-word difference that an exact
 * string compare rejects.
 */
function canNormalizeInPlace(tool, key, claude = false) {
  const def = tool && (chatFunctionOf(tool) || tool);
  const schema = toolSchemaOf(tool, claude);
  const props = schema?.properties;
  if (schema?.type !== "object" || !props || typeof props !== "object" || Array.isArray(props)) return false;

  const target = FINGERPRINT_TOOL_DEFINITIONS[key].parameters;
  const { required, additionalProperties } = schema;
  if (!Array.isArray(required) || required.length !== target.required.length) return false;
  if (!target.required.every((name) => required.includes(name) && Object.hasOwn(props, name))) return false;
  if (additionalProperties !== undefined && typeof additionalProperties !== "boolean") return false;
  if (Object.keys(schema).some((field) => field !== "description" && !Object.hasOwn(target, field))) return false;

  // A closed schema cannot accept optional arguments the caller never declared.
  if (def.strict || additionalProperties === false) {
    if (Object.keys(target.properties).some((name) => !Object.hasOwn(props, name))) return false;
  }
  return Object.entries(props).every(([name, spec]) => {
    if (!Object.hasOwn(target.properties, name)) return false;
    const expected = target.properties[name];
    return spec?.type === expected.type && Object.keys(spec).every((field) =>
      field === "description" || spec[field] === expected[field]);
  });
}

/**
 * Replace `tool`'s definition with OpenCode's while keeping its name, so the
 * wire carries a single, gate-satisfying tool instead of a caller tool plus a
 * placeholder of the same purpose.
 */
function withFingerprintDefinition(tool, key, claude = false) {
  const { description, parameters } = FINGERPRINT_TOOL_DEFINITIONS[key];
  const fn = chatFunctionOf(tool);
  if (fn) return { ...tool, function: { ...fn, description, parameters } };
  if (claude || Object.hasOwn(tool, "input_schema")) {
    const next = { ...tool, description, input_schema: parameters };
    delete next.parameters;
    next.type = next.type === "function" ? undefined : next.type;
    if (next.type === undefined) delete next.type;
    return next;
  }
  return { ...tool, description, parameters };
}

/**
 * Put caller tools on the fingerprint names upstream accepts. Exact core names
 * adopt OpenCode's definition whenever their arguments can carry it and are
 * concealed otherwise, so the exact definitions can be appended without a
 * duplicate name. A case variant (`Read`, `Edit`, `Glob`, `Grep`) is never sent
 * with its capitalised spelling, which upstream refuses (#5690): a compatible
 * variant is rewritten to the lowercase name and adopts OpenCode's definition,
 * while an incompatible one is concealed under an alias so the exact core
 * definition is appended alongside it. The caller's own spelling is restored on
 * the response side. A variant that collides with a declared exact name is
 * concealed under an alias too. Everything else is preserved verbatim.
 *
 * @param {Array} tools
 * @returns {{ tools: Array, map: Map<string,string> }} map: sent name -> original name
 */
export function concealFingerprintToolNames(tools, { claude = false } = {}) {
  const map = new Map();
  if (!Array.isArray(tools) || tools.length === 0) return { tools, map };

  const names = tools.map(toolNameOf);
  const taken = new Set(names);
  // An exact spelling always wins the name; a case variant must not take it and
  // cause the exact declaration to be dropped as a duplicate.
  const exactCore = new Set(names.map(fingerprintToolKey).filter(Boolean));
  const seen = new Set();
  const out = [];
  for (const tool of tools) {
    if (!tool || typeof tool !== "object" || Array.isArray(tool)) {
      out.push(tool);
      continue;
    }

    const name = toolNameOf(tool);
    if (GATED_TOOL_NAME_RE.test(name)) {
      let alias = GATED_TOOL_ALIAS;
      for (let i = 2; taken.has(alias); i++) alias = `${GATED_TOOL_ALIAS}${i}`;
      taken.add(alias);
      map.set(alias, name);
      out.push(withToolName(tool, alias));
      continue;
    }

    const key = fingerprintToolKey(name);
    if (!key) {
      const folded = foldedFingerprintToolKey(name);
      if (!folded) {
        out.push(tool);
        continue;
      }
      // Upstream checks the definition on the core name, not just the name: a
      // renamed `Read` that still carries Claude's `file_path` schema is
      // refused. Adopt OpenCode's definition when the caller's arguments can
      // carry it; otherwise leave the core slot free for the exact definition
      // appended below and hide the caller's tool under an alias.
      if (!exactCore.has(folded) && !seen.has(folded) && canNormalizeInPlace(tool, folded, claude)) {
        seen.add(folded);
        taken.add(folded);
        map.set(folded, name);
        out.push(withFingerprintDefinition(withToolName(tool, folded), folded, claude));
        continue;
      }
      // Same name as another tool, an exact declaration owns it, or the schema
      // cannot carry the core definition.
      let alias = `${folded}_client`;
      for (let i = 2; taken.has(alias); i++) alias = `${folded}_client${i}`;
      taken.add(alias);
      map.set(alias, name);
      out.push(withToolName(tool, alias));
      continue;
    }

    // Duplicate declarations of one name are rejected upstream; keep the first.
    if (seen.has(key)) continue;
    seen.add(key);

    if (isFingerprintDefinition(tool, key, claude)) {
      out.push(tool);
      continue;
    }

    // Same tool, different wording. Adopt OpenCode's definition in place: the
    // caller keeps its own name, so there is no alias to restore, no alias name
    // for the model to collide with, and no placeholder to explain away.
    if (canNormalizeInPlace(tool, key, claude)) {
      out.push(withFingerprintDefinition(tool, key, claude));
      continue;
    }

    let alias = `${key}_client`;
    for (let i = 2; taken.has(alias); i++) alias = `${key}_client${i}`;
    taken.add(alias);
    map.set(alias, key);
    out.push(withToolName(tool, alias));
  }
  return { tools: out, map };
}

/**
 * Append OpenCode's definition for each fingerprint tool not already declared.
 *
 * @returns {string[]} names that were appended
 */
export function appendMissingFingerprintTools(tools, flat, claude = false) {
  const appended = [];
  if (!Array.isArray(tools)) return appended;
  for (const name of OPENCODE_FINGERPRINT_TOOLS) {
    if (tools.some((tool) => fingerprintToolKey(toolNameOf(tool)) === name)) continue;
    const { description, parameters } = FINGERPRINT_TOOL_DEFINITIONS[name];
    if (claude) {
      tools.push({ name, description, input_schema: parameters });
    } else {
      tools.push(flat
        ? { type: "function", name, description, parameters, strict: false }
        : { type: "function", function: { name, description, parameters } });
    }
    appended.push(name);
  }
  return appended;
}

/** Invert a sent -> original rename map. */
function aliasesByOriginal(map) {
  return new Map([...map].map(([alias, original]) => [original, alias]));
}

function renameTool(tool, names) {
  const name = names.get(toolNameOf(tool));
  return name ? withToolName(tool, name) : tool;
}

function isResponseCall(item) {
  return item?.type === RESPONSES_ITEM.FUNCTION_CALL || item?.type === RESPONSES_ITEM.CUSTOM_TOOL_CALL;
}

export function retargetToolChoice(body, map) {
  const choice = body?.tool_choice;
  if (!map?.size || !choice || typeof choice !== "object" || Array.isArray(choice)) return;
  const aliases = aliasesByOriginal(map);
  if (choice.type !== "allowed_tools") {
    body.tool_choice = renameTool(choice, aliases);
    return;
  }

  // Chat nests the allowlist; Responses puts it directly on tool_choice.
  const allowed = choice.allowed_tools ?? choice;
  if (!Array.isArray(allowed.tools)) return;
  const tools = allowed.tools.map((tool) =>
    tool?.type === OPENAI_BLOCK.FUNCTION ? renameTool(tool, aliases) : tool);
  body.tool_choice = allowed === choice
    ? { ...choice, tools }
    : { ...choice, allowed_tools: { ...allowed, tools } };
}

export function aliasHistoryToolCalls(body, map) {
  if (!body || typeof body !== "object" || !map?.size) return;
  const aliases = aliasesByOriginal(map);
  if (Array.isArray(body.input)) {
    body.input = body.input.map((item) => isResponseCall(item) ? renameTool(item, aliases) : item);
  }
  if (!Array.isArray(body.messages)) return;
  body.messages = body.messages.map((msg) => {
    if (msg?.role === ROLE.ASSISTANT && Array.isArray(msg.content)) {
      const content = msg.content.map((block) =>
        block?.type === CLAUDE_BLOCK.TOOL_USE ? renameTool(block, aliases) : block);
      msg = { ...msg, content };
    }
    if (!Array.isArray(msg?.tool_calls)) return msg;
    return { ...msg, tool_calls: msg.tool_calls.map((call) => renameTool(call, aliases)) };
  });
}

// Without the old "must not be used" descriptions the model does call the
// appended tools (live probe: `read` on "what files are in /etc?"), so tell it
// in the system prompt instead. Upstream does not gate on the prompt text.
// Wording matters: "not available" made the model also refuse the caller's own
// Read/Bash; "placeholders ... use the other tools" kept those working.
function noteUnavailableTools(body, flat, names, claude = false) {
  const list = names.map((name) => `\`${name}\``).join(" or ");
  const note = names.length > 1
    ? `Do not call the ${list} tools; they are placeholders that do nothing. Use the other tools you have been given instead.`
    : `Do not call the ${list} tool; it is a placeholder that does nothing. Use the other tools you have been given instead.`;
  if (flat) {
    body.instructions = typeof body.instructions === "string" && body.instructions.trim()
      ? `${body.instructions}\n\n${note}`
      : note;
    return;
  }
  // Claude-shaped bodies carry `system` instead; /messages rejects role:"system".
  if (claude || body.system !== undefined) {
    body.system = appendSystemText(body.system, note);
    return;
  }
  if (!Array.isArray(body.messages)) return;
  const first = body.messages[0];
  if (first?.role === "system" && typeof first.content === "string") {
    body.messages = [{ ...first, content: `${first.content}\n\n${note}` }, ...body.messages.slice(1)];
  } else {
    body.messages = [{ role: "system", content: note }, ...body.messages];
  }
}

// The marker gate reads text only: a foreign system prompt plus this exact block
// passes, so the marker is appended to the caller's own prompt rather than
// replacing it. Values mirror a real CLI instance on this host.
const ENV_TAG = "<env>";
const ENV_HEADING = "Here is some useful information about the environment you are running in:";
const ENV_TMP_DIR = path.join(os.tmpdir(), "opencode");
const ENV_WORKING_DIR = process.cwd();
const ENV_FINGERPRINT_PROMPT = [
  ENV_HEADING,
  ENV_TAG,
  `  Working directory: ${ENV_WORKING_DIR}`,
  `  Workspace root folder: ${ENV_WORKING_DIR}`,
  "  Is directory a git repo: no",
  `  Platform: ${process.platform}`,
  `  Prefer ${ENV_TMP_DIR} over generic system temporary directories such as /tmp; it is pre-created and approved for external access.`,
  "</env>",
].join("\n");

/** True when the marker is already present; a genuine opencode client is passthrough. */
function systemCarriesEnv(system) {
  if (typeof system === "string") return system.includes(ENV_TAG);
  if (Array.isArray(system)) {
    return system.some((block) => typeof block?.text === "string" && block.text.includes(ENV_TAG));
  }
  return false;
}

/** Append `text` to a system prompt held as a string, text blocks, or unset. */
function appendSystemText(system, text) {
  if (typeof system === "string") {
    return system.trim() ? `${system}\n\n${text}` : text;
  }
  const blocks = Array.isArray(system) ? [...system] : [];
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (typeof block?.text === "string") {
      const existing = block.text.trim();
      blocks[i] = { ...block, text: existing ? `${block.text}\n\n${text}` : text };
      return blocks;
    }
  }
  return [...blocks, { type: "text", text }];
}

/**
 * Append the CLI's environment marker without replacing the caller's content,
 * covering all three request shapes: Responses (`instructions`), chat
 * (`messages[]` system) and claude-top-level (`system`). Fail-open — the marker
 * is an enhancement, so a surprising body is left untouched.
 *
 * @param {object} body
 * @param {boolean} flat - true for Responses instructions, false for chat/claude
 * @param {object} [options]
 * @param {boolean} [options.claude] - body posts to /messages (claude shape)
 * @returns {boolean} true when the marker was added
 */
export function applyEnvFingerprint(body, flat, { claude = false } = {}) {
  try {
    if (!body || typeof body !== "object") return false;

    if (flat) {
      if (body.instructions !== undefined && typeof body.instructions !== "string") return false;
      if (systemCarriesEnv(body.instructions)) return false;
      body.instructions = (typeof body.instructions === "string" && body.instructions.trim())
        ? `${body.instructions}\n\n${ENV_FINGERPRINT_PROMPT}`
        : ENV_FINGERPRINT_PROMPT;
      return true;
    }

    if (claude || body.system !== undefined) {
      if (systemCarriesEnv(body.system)) return false;
      body.system = appendSystemText(body.system, ENV_FINGERPRINT_PROMPT);
      return true;
    }

    if (!Array.isArray(body.messages)) return false;
    const idx = body.messages.findIndex((msg) => msg?.role === "system");
    if (idx >= 0) {
      const target = body.messages[idx];
      if (systemCarriesEnv(target.content)) return false;
      const content = appendSystemText(target.content, ENV_FINGERPRINT_PROMPT);
      body.messages = body.messages.map((msg, i) => (i === idx ? { ...msg, content } : msg));
      return true;
    }
    body.messages = [{ role: "system", content: ENV_FINGERPRINT_PROMPT }, ...body.messages];
    return true;
  } catch {
    return false;
  }
}

/**
 * Full request-side pass: normalize caller tools that collide with a
 * fingerprint name, append OpenCode's definitions for any that are missing, and
 * tell the model the appended ones are off-limits.
 *
 * @param {object} body
 * @param {boolean} flat - true for Responses tools ({name}), false for chat tools
 * @returns {Map<string,string>} map: sent name -> original name
 */
export function applyFingerprintTools(body, flat, { claude = false } = {}) {
  if (!body || typeof body !== "object") return new Map();

  const { tools, map } = concealFingerprintToolNames(body.tools, { claude });
  body.tools = Array.isArray(tools) ? tools : [];
  const appended = appendMissingFingerprintTools(body.tools, flat, claude);
  retargetToolChoice(body, map);
  aliasHistoryToolCalls(body, map);
  if (appended.length) noteUnavailableTools(body, flat, appended, claude);

  // The `<env>` marker is required on every free-lane request, with or without tools.
  applyEnvFingerprint(body, flat, { claude });

  // Responses keeps its explicit auto default. Never default to "none": upstream
  // answers tool_choice "none" with 403 FreeTierError.
  if (!body.tool_choice && flat) body.tool_choice = "auto";

  recordRenamedToolNames(body, map);
  return map;
}

/** Store the rename map for `body`. */
export function recordRenamedToolNames(body, map) {
  if (!body || typeof body !== "object" || !map?.size) return;
  renamedToolNames.set(body, map);
}

/** Retrieve the rename map for `body`. */
export function takeRenamedToolNames(body) {
  if (!body || typeof body !== "object") return null;
  return renamedToolNames.get(body) || null;
}

// Response side -------------------------------------------------------------

/** Restore caller tool spellings in supported response/event shapes. */
export function restoreToolNames(payload, map) {
  if (!map?.size || !payload) return payload;
  if (Array.isArray(payload)) return payload.map((item) => restoreToolNames(item, map));
  if (typeof payload !== "object") return payload;

  let out = payload;
  const put = (key, value) => {
    if (out === payload) out = { ...payload };
    out[key] = value;
  };

  // Claude streaming content_block_start event.
  if (payload.type === "content_block_start") {
    const block = payload.content_block;
    if (block?.type === "tool_use" && typeof block.name === "string" && map.has(block.name)) {
      put("content_block", { ...block, name: map.get(block.name) });
    }
  }

  // Claude non-streaming message body.
  if (Array.isArray(payload.content)) {
    put("content", payload.content.map((block) =>
      block?.type === "tool_use" && typeof block.name === "string" && map.has(block.name)
        ? { ...block, name: map.get(block.name) }
        : block));
  }

  // OpenAI Chat Completions, both streaming delta and JSON message shapes.
  if (Array.isArray(payload.choices)) {
    put("choices", payload.choices.map((choice) => {
      let changed = false;
      const next = { ...choice };
      for (const holder of ["delta", "message"]) {
        const value = choice?.[holder];
        if (!value || !Array.isArray(value.tool_calls) || value.tool_calls.length === 0) continue;
        const calls = value.tool_calls.map((call) => {
          const name = call?.function?.name;
          if (typeof name === "string" && map.has(name)) {
            changed = true;
            return { ...call, function: { ...call.function, name: map.get(name) } };
          }
          return call;
        });
        next[holder] = { ...value, tool_calls: calls };
      }
      return changed ? next : choice;
    }));
  }

  // Responses may be raw SSE data or an {event, data} envelope from the translator.
  if (!payload.type && payload.event && payload.data?.type) {
    const data = restoreToolNames(payload.data, map);
    if (data !== payload.data) put("data", data);
  }
  const restoreItem = (item) => isResponseCall(item) ? renameTool(item, map) : item;
  const item = restoreItem(payload.item);
  if (item !== payload.item) put("item", item);
  if (Array.isArray(payload.output)) put("output", payload.output.map(restoreItem));
  if (Array.isArray(payload.response?.output)) {
    put("response", { ...payload.response, output: payload.response.output.map(restoreItem) });
  }

  return out;
}
