// Normalize image payloads into a MIME type the upstream will actually accept.
//
// Some providers hard-reject anything outside a tiny allowlist. JetBrains AI is
// the loud one: `400 You uploaded an unsupported image. Please make sure your
// image has of one the following formats: ['png', 'jpeg', 'gif', 'webp']`, and
// for a data URI whose MIME is not `image/*` at all it answers
// `400 Invalid MIME type. Only image types are supported.`
//
// Clients send AVIF/TIFF/BMP/HEIC, or base64 with a wrong/absent MIME. Those
// bytes are fine images — they just need re-encoding before dispatch. Runs on
// the SOURCE body (before translation), same as the image prefetch concern.
import { FORMATS } from "../formats.js";
import { parseDataUri, fetchImageAsBase64 } from "./image.js";
import { MAX_IMAGE_BYTES } from "../../config/mediaConfig.js";

// The four types JetBrains lists in its rejection message.
const ALLOWED = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

// Providers with a hard image allowlist. Extend as more upstreams get found.
export const STRICT_IMAGE_PROVIDERS = new Set(["jetbrains"]);

// Magic-byte sniff for formats the shared detector does not know (avif/tiff).
function sniffMime(buf) {
  if (buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return "image/gif";
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
      && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return "image/webp";
  if (buf[0] === 0x42 && buf[1] === 0x4d) return "image/bmp";
  // ISO-BMFF: size(4) "ftyp" brand(4) — avif/avis/heic/mif1
  if (buf.slice(4, 8).toString("latin1") === "ftyp") {
    const brand = buf.slice(8, 12).toString("latin1");
    if (brand === "avif" || brand === "avis") return "image/avif";
    if (brand === "heic" || brand === "heix" || brand === "mif1") return "image/heic";
  }
  // TIFF: II*\0 (little) or MM\0* (big)
  if ((buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a) ||
      (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a)) return "image/tiff";
  return null;
}

// Hard cap for re-encoding. The fetch path already caps at MAX_IMAGE_BYTES, but an
// inline base64 screenshot can legitimately be larger; anything past this is dropped.
const REENCODE_MAX_BYTES = 40 * 1024 * 1024;

// Re-encode to a format in ALLOWED. PNG keeps transparency, JPEG keeps photos small.
async function reencode(buf) {
  const { default: sharp } = await import("sharp");
  const img = sharp(buf, { failOn: "none" });
  const meta = await img.metadata();
  if (!meta || !meta.width) return null;
  if (meta.hasAlpha) {
    return { mime: "image/png", data: await sharp(buf, { failOn: "none" }).png().toBuffer() };
  }
  return { mime: "image/jpeg", data: await sharp(buf, { failOn: "none" }).jpeg({ quality: 88 }).toBuffer() };
}

/**
 * Normalize one image reference ({ get, set, omit }) in place.
 * @returns {Promise<"kept"|"rewritten"|"omitted">}
 */
async function normalizeRef(ref) {
  const url = ref.get();
  if (typeof url !== "string" || !url) return "kept";

  let buf = null;
  let declared = null;
  const parsed = parseDataUri(url);
  if (parsed) {
    declared = String(parsed.mimeType || "").toLowerCase();
    try { buf = Buffer.from(parsed.base64 || "", "base64"); } catch { ref.omit(); return "omitted"; }
    if (!buf || !buf.length) { ref.omit(); return "omitted"; }
    if (buf.length > REENCODE_MAX_BYTES) { ref.omit(); return "omitted"; }
  } else if (url.startsWith("data:")) {
    // Malformed data URI (empty payload / missing ,) — the upstream answers
    // "Invalid base64 image_url", so drop it here instead.
    ref.omit();
    return "omitted";
  } else if (url.startsWith("http://") || url.startsWith("https://")) {
    // Pull it in (SSRF-guarded, size-capped) so the MIME can be verified instead
    // of trusting the upstream's own fetch/redirect.
    const fetched = await fetchImageAsBase64(url);
    if (!fetched) { ref.omit(); return "omitted"; }
    const p = parseDataUri(fetched.url);
    if (!p) { ref.omit(); return "omitted"; }
    declared = String(p.mimeType || "").toLowerCase();
    buf = Buffer.from(p.base64 || "", "base64");
    if (!buf.length) { ref.omit(); return "omitted"; }
  } else {
    return "kept";
  }

  // Trust the bytes, never the declared MIME. A payload labelled image/png can hold
  // AVIF, HEIC or plain garbage; only magic bytes decide whether it is already ok.
  const sniffed = sniffMime(buf);
  if (sniffed && ALLOWED.has(sniffed)) {
    if (declared === sniffed) return "kept";
    ref.set(`data:${sniffed};base64,${buf.toString("base64")}`);
    return "rewritten";
  }

  let out = null;
  try { out = await reencode(buf); } catch { out = null; }
  if (!out) {
    // Undecodable / unsupported beyond sharp's reach: drop it rather than forward
    // bytes the upstream will hard-reject (turning a whole turn into a 400).
    ref.omit();
    return "omitted";
  }
  ref.set(`data:${out.mime};base64,${out.data.toString("base64")}`);
  return "rewritten";
}

const OMIT_TEXT = "[image omitted: unsupported image data]";

// Collect {get,set,omit} accessors for every image in a source body.
function collectRefs(body, sourceFormat) {
  const refs = [];

  const wrapOpenAIPart = (part, getter, setter) => ({
    get: getter,
    set: setter,
    omit: () => {
      part.type = "text";
      part.text = OMIT_TEXT;
      delete part.image_url;
    },
  });

  const pushOpenAI = (messages) => {
    for (const msg of messages || []) {
      if (!Array.isArray(msg?.content)) continue;
      for (let i = 0; i < msg.content.length; i++) {
        const part = msg.content[i];
        if (part?.type === "image_url") {
          const u = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
          refs.push(wrapOpenAIPart(part, () => u, (v) => {
            if (typeof part.image_url === "string") part.image_url = v;
            else part.image_url = { ...(part.image_url || {}), url: v };
          }));
        } else if (part?.type === "image" && part?.image_url) {
          // legacy {type:"image", image_url:"..."} shape
          refs.push(wrapOpenAIPart(part, () => part.image_url, (v) => { part.image_url = v; }));
        }
      }
    }
  };

  const pushResponses = (input) => {
    for (const item of input || []) {
      if (!Array.isArray(item?.content)) continue;
      for (const part of item.content) {
        if (part?.type !== "input_image") continue;
        const u = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
        refs.push({
          get: () => u,
          set: (v) => { part.image_url = typeof part.image_url === "string" || !part.image_url ? v : { ...part.image_url, url: v }; },
          omit: () => {
            part.type = "input_text";
            part.text = OMIT_TEXT;
            delete part.image_url;
            delete part.file_id;
          },
        });
      }
    }
  };

  const pushClaude = (messages) => {
    for (const msg of messages || []) {
      if (!Array.isArray(msg?.content)) continue;
      for (const block of msg.content) {
        if (block?.type !== "image" || !block.source) continue;
        const src = block.source;
        if (src.type === "base64" && src.data) {
          refs.push({
            get: () => `data:${src.media_type || "application/octet-stream"};base64,${src.data}`,
            set: (v) => {
              const p = parseDataUri(v);
              if (!p) return;
              block.source = { type: "base64", media_type: p.mimeType, data: p.base64 };
            },
            omit: () => { block.type = "text"; block.text = OMIT_TEXT; delete block.source; },
          });
        } else if (src.type === "url" && src.url) {
          refs.push({
            get: () => src.url,
            set: (v) => {
              const p = parseDataUri(v);
              block.source = p ? { type: "base64", media_type: p.mimeType, data: p.base64 } : { type: "url", url: v };
            },
            omit: () => { block.type = "text"; block.text = OMIT_TEXT; delete block.source; },
          });
        }
      }
    }
  };

  const pushGemini = (contents) => {
    for (const c of contents || []) {
      for (const p of c.parts || []) {
        const inline = p?.inlineData || p?.inline_data;
        if (!inline?.data) continue;
        refs.push({
          get: () => `data:${inline.mimeType || inline.mime_type || "application/octet-stream"};base64,${inline.data}`,
          set: (v) => {
            const d = parseDataUri(v);
            if (!d) return;
            const mimeKey = p.inlineData ? "mimeType" : "mime_type";
            inline[mimeKey] = d.mimeType;
            inline.data = d.base64;
          },
          omit: () => { p.text = OMIT_TEXT; delete p.inlineData; delete p.inline_data; },
        });
      }
    }
  };

  switch (sourceFormat) {
    case FORMATS.OPENAI_RESPONSES:
      pushResponses(body.input);
      break;
    case FORMATS.CLAUDE:
      pushClaude(body.messages);
      break;
    case FORMATS.GEMINI:
    case FORMATS.GEMINI_CLI:
    case FORMATS.VERTEX:
      pushGemini(body.contents);
      break;
    default:
      pushOpenAI(body.messages);
      pushResponses(body.input);
  }
  return refs;
}

/**
 * Diagnostic: summarize every image reference found in the body without mutating it.
 * Used by the strict-provider log line so a rejected payload can be identified from
 * the gateway journal alone.
 */
export function describeImages(body, sourceFormat) {
  if (!body) return { found: 0, shapes: [] };
  const refs = collectRefs(body, sourceFormat);
  const shapes = [];
  for (const ref of refs) {
    const url = ref.get();
    if (typeof url !== "string" || !url) { shapes.push({ kind: "empty" }); continue; }
    const p = parseDataUri(url);
    if (p) {
      const buf = Buffer.from(p.base64 || "", "base64");
      let real = null;
      try { real = sniffMime(buf); } catch { real = null; }
      shapes.push({ kind: "data", declared: p.mimeType, bytes: buf.length, real });
    } else if (/^https?:\/\//i.test(url)) {
      shapes.push({ kind: "url", host: url.slice(0, 60) });
    } else {
      shapes.push({ kind: "other", sample: url.slice(0, 40) });
    }
  }
  return { found: refs.length, shapes };
}

/**
 * Rewrite unsupported image payloads into a format the provider accepts.
 * Undecodable images are replaced with a text note instead of being forwarded,
 * so one bad screenshot can't turn the whole turn into an upstream 400.
 *
 * @param {object} body - request body in source format (mutated in place)
 * @param {string} sourceFormat
 * @param {string} targetFormat
 * @param {string} provider
 * @returns {Promise<{found:number, rewritten:number, omitted:number}>}
 */
export async function normalizeImageFormats(body, sourceFormat, targetFormat, provider) {
  const stats = { found: 0, rewritten: 0, omitted: 0 };
  if (!body || !STRICT_IMAGE_PROVIDERS.has(provider)) return stats;
  const refs = collectRefs(body, sourceFormat);
  stats.found = refs.length;
  for (const ref of refs) {
    try {
      const r = await normalizeRef(ref);
      if (r === "rewritten") stats.rewritten++;
      else if (r === "omitted") stats.omitted++;
    } catch { /* fail-open per image */ }
  }
  return stats;
}
