// Claude thinking signature validation (ported from CLIProxyAPI internal/signature).
// E-form: single-layer base64, decoded[0] == 0x12 (Claude marker).
// R-form: double-layer base64, outer decoded[0] == 'E', inner decoded[0] == 0x12.
// C-form (CAIS/CAQS, newest models e.g. opus-5/5.5, fable-5): single-layer base64,
// decoded[0] == 0x08 (envelope version varint), structurally validated below.
// Cache prefix "...#sig" stripped before validation.

const MAX_CLAUDE_SIGNATURE_LEN = 32 * 1024 * 1024;
const CLAUDE_SIGNATURE_MARKER = 0x12;
const CLAUDE_CAIS_MARKER = 0x08;
const CLAUDE_CAIS_MODEL_TEXT_PREFIX = "claude-";
const CLAUDE_CAQS_MIN_ENVELOPE_VERSION = 4;
const CLAUDE_CAQS_BLOCK_KINDS = new Set(["thinking", "narration"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const WIRE = { VARINT: 0, FIXED64: 1, BYTES: 2, FIXED32: 5 };

function stripCachePrefix(rawSignature) {
  const sig = (rawSignature || "").trim();
  if (!sig) return "";
  const idx = sig.indexOf("#");
  return idx >= 0 ? sig.slice(idx + 1).trim() : sig;
}

export function hasClaudeSignaturePrefix(rawSignature) {
  const sig = stripCachePrefix(rawSignature);
  return sig.length > 0 && (sig[0] === "E" || sig[0] === "R");
}

function readVarint(buf, offset) {
  let value = 0n;
  let shift = 0n;
  for (let i = offset; i < buf.length && i < offset + 10; i++) {
    const byte = buf[i];
    value |= BigInt(byte & 0x7f) << shift;
    if (byte < 0x80) return { value, next: i + 1 };
    shift += 7n;
  }
  throw new Error("malformed varint");
}

// Walks top-level protobuf fields; throws on any malformed tag/length (strict like protowire).
function walkProtobuf(buf, visit) {
  let offset = 0;
  while (offset < buf.length) {
    const tag = readVarint(buf, offset);
    offset = tag.next;
    const num = Number(tag.value >> 3n);
    const type = Number(tag.value & 7n);
    if (num < 1) throw new Error("invalid field number");
    if (type === WIRE.VARINT) {
      const v = readVarint(buf, offset);
      offset = v.next;
      visit(num, type, v.value);
    } else if (type === WIRE.BYTES) {
      const len = readVarint(buf, offset);
      const start = len.next;
      const end = start + Number(len.value);
      if (len.value > BigInt(buf.length) || end > buf.length) throw new Error("truncated bytes field");
      offset = end;
      visit(num, type, buf.subarray(start, end));
    } else if (type === WIRE.FIXED64 || type === WIRE.FIXED32) {
      const size = type === WIRE.FIXED64 ? 8 : 4;
      if (offset + size > buf.length) throw new Error("truncated fixed field");
      offset += size;
      visit(num, type, null);
    } else {
      throw new Error(`unsupported wire type ${type}`);
    }
  }
}

function expectType(type, want, label) {
  if (type !== want) throw new Error(`${label} has wrong wire type`);
}

function decodeUtf8(bytes, label) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${label} must be valid UTF-8`);
  }
}

// Mirrors CLIProxyAPI inspectClaudeCAISPayload: envelope → container → channel block.
function inspectClaudeCaisPayload(decoded) {
  if (!decoded.length || decoded[0] !== CLAUDE_CAIS_MARKER) throw new Error("missing CAIS marker");

  let envelopeVersion = 0n;
  let container = null;
  walkProtobuf(decoded, (num, type, value) => {
    if (num === 1) { expectType(type, WIRE.VARINT, "envelope version"); envelopeVersion = value; }
    else if (num === 2) { expectType(type, WIRE.BYTES, "container"); container = value; }
    else if (num === 3) expectType(type, WIRE.VARINT, "trailer");
  });
  if (!container) throw new Error("missing container");

  let channelBlock = null;
  let containerSignatureLen = 0;
  walkProtobuf(container, (num, type, value) => {
    if (num === 1) { expectType(type, WIRE.BYTES, "channel block"); channelBlock = value; }
    else if (num === 5) { expectType(type, WIRE.BYTES, "container signature"); containerSignatureLen = value.length; }
  });
  if (!channelBlock) throw new Error("missing channel block");

  let haveChannelId = false;
  let haveSignature = false;
  let haveModelText = false;
  let blockKind = "";
  walkProtobuf(channelBlock, (num, type, value) => {
    if (num === 1) { expectType(type, WIRE.VARINT, "channel_id"); haveChannelId = true; }
    else if (num === 2 || num === 3 || num === 7) expectType(type, WIRE.VARINT, `channel field ${num}`);
    else if (num === 5) {
      expectType(type, WIRE.BYTES, "channel signature");
      if (!value.length) throw new Error("empty channel signature");
      haveSignature = true;
    } else if (num === 6) {
      expectType(type, WIRE.BYTES, "model_text");
      const text = decodeUtf8(value, "model_text");
      if (!text.startsWith(CLAUDE_CAIS_MODEL_TEXT_PREFIX)) throw new Error("model_text is not claude-*");
      haveModelText = true;
    } else if (num === 8) {
      expectType(type, WIRE.BYTES, "block kind");
      blockKind = decodeUtf8(value, "block kind");
    } else if (num === 11) {
      expectType(type, WIRE.BYTES, "context id");
      if (!UUID_RE.test(decodeUtf8(value, "context id"))) throw new Error("context id is not a UUID");
    }
  });

  const isCaqs = envelopeVersion >= BigInt(CLAUDE_CAQS_MIN_ENVELOPE_VERSION);
  if (!haveSignature && isCaqs && containerSignatureLen > 0) haveSignature = true;
  if (!haveChannelId) throw new Error("missing channel_id");
  if (!haveSignature) throw new Error("missing signature bytes");
  if (!isCaqs && !haveModelText) throw new Error("missing model_text");
  if (isCaqs && !CLAUDE_CAQS_BLOCK_KINDS.has(blockKind)) throw new Error(`unexpected block kind "${blockKind}"`);
}

// Strict base64 (Go StdEncoding): rejects chars Buffer.from would silently skip.
function decodeStrictBase64(sig) {
  const decoded = Buffer.from(sig, "base64");
  if (decoded.toString("base64") !== sig) return null;
  return decoded;
}

function isValidClaudeCaisSignature(sig) {
  const decoded = decodeStrictBase64(sig);
  if (!decoded) return false;
  try {
    inspectClaudeCaisPayload(decoded);
    return true;
  } catch {
    return false;
  }
}

// Strict-ish: validates base64 layers + Claude marker byte (E/R) or full CAIS structure (C).
export function isValidClaudeSignature(rawSignature) {
  const sig = stripCachePrefix(rawSignature);
  if (!sig || sig.length > MAX_CLAUDE_SIGNATURE_LEN) return false;

  try {
    if (sig[0] === "E") {
      const decoded = Buffer.from(sig, "base64");
      return decoded.length > 0 && decoded[0] === CLAUDE_SIGNATURE_MARKER;
    }
    if (sig[0] === "R") {
      const outer = Buffer.from(sig, "base64");
      if (!outer.length || outer[0] !== 0x45) return false; // 'E'
      const inner = Buffer.from(outer.toString(), "base64");
      return inner.length > 0 && inner[0] === CLAUDE_SIGNATURE_MARKER;
    }
    if (sig[0] === "C") return isValidClaudeCaisSignature(sig);
    return false;
  } catch {
    return false;
  }
}
