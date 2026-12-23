// Both adapters send inlineData parts. Never download client URLs or silently
// turn a failed edit request into a billable text-only generation.
function invalidReference() {
  return Object.assign(new Error("Supply reference images as base64 or data:image URLs. Convert remote URLs to base64 first."), { status: 400 });
}

function inlineImage(input) {
  let mimeType = "image/png";
  if (input && typeof input === "object") {
    const source = input.inlineData ?? input.inline_data ?? input;
    mimeType = source.mimeType ?? source.mime_type ?? mimeType;
    input = source.image_url?.url ?? source.image_url ?? source.url ?? source.data ?? source.b64_json;
  }
  if (typeof input !== "string") throw invalidReference();
  let data = input.trim();
  if (data.startsWith("data:")) {
    const prefix = /^data:(image\/[a-z0-9.+-]+);base64,/i.exec(data);
    if (!prefix) throw invalidReference();
    mimeType = prefix[1];
    data = data.slice(prefix[0].length);
  }
  if (typeof mimeType !== "string" || !/^image\/[a-z0-9.+-]+$/i.test(mimeType)) throw invalidReference();
  data = data.replace(/\s/g, "");
  if (!data || /[^A-Za-z0-9+/=]/.test(data) || data.length % 4 === 1 ||
      (data.includes("=") && (data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={1,2}$/.test(data)))) {
    throw invalidReference();
  }
  return { inlineData: { mimeType, data } };
}

export function geminiImageReferences(body, limit = Infinity) {
  const sources = [body.reference_images, body.images, body.reference_image, body.image, body.image_url]
    .flatMap(value => value == null ? [] : Array.isArray(value) ? value : [value]);
  if (sources.length > limit) {
    throw Object.assign(new Error("Provide at most " + limit + " reference images"), { status: 400 });
  }
  return sources.map(inlineImage);
}
