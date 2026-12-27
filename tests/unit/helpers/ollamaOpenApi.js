// Validates 9router's Ollama server responses against Ollama's own OpenAPI spec.
//
// The spec is Ollama's, not ours: tests/fixtures/ollama-openapi.yaml, fetched from
// https://raw.githubusercontent.com/ollama/ollama/a5b506379a2d9e5584453b1427016bc030b627fc/docs/openapi.yaml. A response
// that no longer matches a schema Ollama publishes fails here, so an Ollama client
// that relies on the published contract sees the break in CI, not in production.
//
// This is a validator for the subset of JSON Schema that Ollama's spec uses: $ref,
// type, properties, required, items, enum, oneOf/anyOf, nullable, additionalProperties,
// and format date-time (the only format an Ollama client parses strictly).
// A keyword it does not know is reported as an error, so a spec change cannot pass
// silently as "nothing to check".
//
// Consumer: tests/unit/ollama-openapi-conformance.test.js.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SPEC_PATH = path.join(HERE, "..", "..", "fixtures", "ollama-openapi.yaml");

/** The spec text. @returns {string} */
export function loadSpecText() {
  return fs.readFileSync(SPEC_PATH, "utf8");
}

/**
 * Split a flow sequence's inside on the commas that are not inside quotes.
 * @param {string} inner text between [ and ]
 * @returns {string[]} items
 */
function splitFlowItems(inner) {
  const items = [];
  let current = "";
  let quote = null;
  for (const char of inner) {
    if (quote) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === ",") {
      items.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  items.push(current);
  return items;
}

/**
 * One inline YAML value. Flow sequences ([a, "b"]) become arrays and flow mappings
 * are read as JSON; Ollama's spec writes required, enum and type lists this way.
 * @param {string} raw inline value
 * @returns {*} parsed value
 */
function parseScalar(raw) {
  const value = raw.trim();
  if (value.startsWith("[") && value.endsWith("]")) {
    const inner = value.slice(1, -1).trim();
    return inner ? splitFlowItems(inner).map((item) => parseScalar(item)) : [];
  }
  if (value.startsWith("{") && value.endsWith("}")) {
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }
  if (value === "true") return true;
  if (value === "false") return false;
  if (value === "null") return null;
  if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value);
  return value.replace(/^["']|["']$/g, "");
}

/**
 * Parse the YAML subset Ollama's spec uses: mappings, lists, inline scalars and
 * single-line flow collections. No anchors, aliases or multi-line scalars appear in it.
 * @param {string} text YAML text
 * @returns {object} parsed document
 */
export function parseYaml(text) {
  const lines = text.split("\n");
  const root = {};
  const stack = [{ indent: -1, value: root }];
  let pendingKey = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const indent = line.match(/^ */)[0].length;
    const content = line.slice(indent);

    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop();
    const parent = stack[stack.length - 1].value;

    if (content.startsWith("- ")) {
      const item = content.slice(2);
      if (Array.isArray(parent)) {
        const colon = item.indexOf(": ");
        if (colon > 0) {
          const key = item.slice(0, colon);
          const inline = item.slice(colon + 2);
          const obj = {};
          obj[key] = inline ? parseScalar(inline) : {};
          parent.push(obj);
          stack.push({ indent, value: obj });
          pendingKey = inline ? null : key;
        } else {
          parent.push(parseScalar(item));
        }
      }
      continue;
    }

    const colon = content.indexOf(":");
    if (colon < 0) continue;
    const key = content.slice(0, colon).trim().replace(/^["']|["']$/g, "");
    const inline = content.slice(colon + 1).trim();
    if (/^[|>][+-]?$/.test(inline)) {
      // Block scalar: the more-indented lines below are its text, not keys.
      const text = [];
      while (i + 1 < lines.length && (!lines[i + 1].trim() || lines[i + 1].match(/^ */)[0].length > indent)) {
        text.push(lines[++i].trim());
      }
      if (!Array.isArray(parent)) parent[key] = text.join("\n").trim();
      pendingKey = null;
    } else if (inline) {
      if (Array.isArray(parent)) continue;
      parent[key] = parseScalar(inline);
      pendingKey = null;
    } else {
      if (Array.isArray(parent)) continue;
      const next = lines.slice(i + 1).find((l) => l.trim() && !l.trim().startsWith("#"));
      if (!next) {
        parent[key] = {};
        continue;
      }
      const nextIndent = next.match(/^ */)[0].length;
      const container = /^\s*-\s/.test(next) ? [] : {};
      parent[key] = container;
      stack.push({ indent, value: container });
      pendingKey = key;
    }
  }
  void pendingKey;
  return root;
}

const TYPE_CHECKS = {
  object: (value) => typeof value === "object" && value !== null && !Array.isArray(value),
  array: (value) => Array.isArray(value),
  string: (value) => typeof value === "string",
  integer: (value) => Number.isInteger(value),
  number: (value) => typeof value === "number",
  boolean: (value) => typeof value === "boolean",
  null: (value) => value === null,
};

function dereference(spec, schema) {
  let current = schema;
  const seen = new Set();
  while (current && typeof current.$ref === "string") {
    if (seen.has(current.$ref)) return current;
    seen.add(current.$ref);
    const name = current.$ref.split("/").pop();
    current = spec.components?.schemas?.[name];
  }
  return current;
}

const KNOWN_KEYWORDS = new Set([
  "$ref", "type", "properties", "required", "items", "enum", "description", "format", "deprecated",
  "nullable", "oneOf", "anyOf", "allOf", "additionalProperties", "default", "example", "title",
  "minimum", "maximum", "minItems", "maxItems", "minLength", "maxLength", "pattern", "const",
  "x-mint", "x-codeSamples", "discriminator", "readOnly", "writeOnly",
]);

/** RFC 3339 date-time, the only form Go's time.Time decodes. */
const RFC3339_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * minimum, maximum, minItems, maxItems, minLength, maxLength, pattern and const.
 * @param {object} schema resolved schema
 * @param {*} value the value to check
 * @param {string} at path label for messages
 * @returns {string[]} problems
 */
function boundProblemsOf(schema, value, at) {
  const problems = [];
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) problems.push(`${at}: below minimum ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) problems.push(`${at}: above maximum ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) problems.push(`${at}: fewer than ${schema.minItems} items`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) problems.push(`${at}: more than ${schema.maxItems} items`);
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) problems.push(`${at}: shorter than ${schema.minLength}`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) problems.push(`${at}: longer than ${schema.maxLength}`);
    if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) problems.push(`${at}: does not match ${schema.pattern}`);
  }
  if (schema.const !== undefined && value !== schema.const) problems.push(`${at}: is not ${JSON.stringify(schema.const)}`);
  return problems;
}

/**
 * Keywords whose parsed value has the wrong shape: required and enum must be lists,
 * type a known type name or a list of them. A mis-parsed spec must fail, not turn
 * required into a list of characters or enum into a substring test.
 * @param {object} schema resolved schema
 * @param {string} at path label for messages
 * @returns {string[]} problems
 */
function malformedKeywordsOf(schema, at) {
  const problems = [];
  for (const keyword of ["required", "enum"]) {
    if (schema[keyword] !== undefined && !Array.isArray(schema[keyword])) {
      problems.push(`${at}: schema keyword "${keyword}" is not a list`);
    }
  }
  const types = schema.type === undefined ? [] : [schema.type].flat();
  for (const type of types) {
    if (!(type in TYPE_CHECKS)) problems.push(`${at}: unknown schema type ${JSON.stringify(type)}`);
  }
  return problems;
}

/**
 * Validate one value against one schema.
 * @param {object} spec parsed OpenAPI document
 * @param {object} schema schema or $ref
 * @param {*} value the value to check
 * @param {string} at path label for messages
 * @returns {string[]} problems, empty when the value conforms
 */
export function validateValue(spec, schema, value, at = "$") {
  const resolved = dereference(spec, schema);
  if (!resolved || typeof resolved !== "object") return [`${at}: no schema`];

  for (const key of Object.keys(resolved)) {
    if (!KNOWN_KEYWORDS.has(key)) return [`${at}: unsupported schema keyword "${key}"`];
  }
  const malformed = malformedKeywordsOf(resolved, at);
  if (malformed.length > 0) return malformed;
  if (resolved.nullable === true && value === null) return [];
  if (resolved.oneOf) {
    const matches = resolved.oneOf.filter((branch) => validateValue(spec, branch, value, at).length === 0).length;
    if (matches !== 1) return [`${at}: matches ${matches} oneOf variants, expected exactly 1`];
  }
  if (resolved.anyOf && !resolved.anyOf.some((branch) => validateValue(spec, branch, value, at).length === 0)) {
    return [`${at}: matches no anyOf variant`];
  }
  const bounds = boundProblemsOf(resolved, value, at);
  if (bounds.length > 0) return bounds;
  if (resolved.allOf) {
    return resolved.allOf.flatMap((branch) => validateValue(spec, branch, value, at));
  }
  if (resolved.enum && !resolved.enum.includes(value)) return [`${at}: ${JSON.stringify(value)} not in enum`];

  if (resolved.format === "date-time" && typeof value === "string" && !RFC3339_DATE_TIME.test(value)) {
    // Ollama's Go client decodes these as time.Time and rejects anything else, "" included.
    return [`${at}: ${JSON.stringify(value)} is not a date-time`];
  }
  const expected = Array.isArray(resolved.type) ? resolved.type : resolved.type ? [resolved.type] : null;
  if (expected && !expected.some((type) => TYPE_CHECKS[type]?.(value))) {
    return [`${at}: expected ${expected.join("|")}, got ${Array.isArray(value) ? "array" : typeof value}`];
  }
  if (Array.isArray(value) && resolved.items) {
    return value.flatMap((item, index) => validateValue(spec, resolved.items, item, `${at}[${index}]`));
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const problems = [];
    for (const name of resolved.required || []) {
      if (value[name] === undefined) problems.push(`${at}: missing required "${name}"`);
    }
    for (const [name, child] of Object.entries(resolved.properties || {})) {
      if (value[name] !== undefined) problems.push(...validateValue(spec, child, value[name], `${at}.${name}`));
    }
    if (resolved.additionalProperties === false) {
      for (const name of Object.keys(value)) {
        if (!(name in (resolved.properties || {}))) problems.push(`${at}: unexpected "${name}"`);
      }
    }
    return problems;
  }
  return [];
}

/**
 * Validate a response body against one operation's success schema.
 * @param {object} spec parsed OpenAPI document
 * @param {string} method lower-case HTTP method
 * @param {string} route OpenAPI path, for example "/api/show"
 * @param {*} body parsed response body
 * @returns {string[]} problems, empty when the body conforms
 */
export function validateAgainstSpec(spec, method, route, body) {
  const operation = spec.paths?.[route]?.[method];
  if (!operation) return [`no operation ${method.toUpperCase()} ${route} in the spec`];
  const ok = operation.responses?.["200"]?.content?.["application/json"]?.schema;
  if (!ok) return [`no 200 JSON schema for ${method.toUpperCase()} ${route}`];
  return validateValue(spec, ok, body);
}
