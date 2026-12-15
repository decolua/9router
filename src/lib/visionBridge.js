// Vision Bridge experiment — lets a text-only ("blind") model answer requests
// that carry images. The primary model never sees a pixel: every image in the
// request is routed to a paired vision-capable "eyes" model, which returns a
// detailed text description; the descriptions are then injected into the
// conversation as plain text in place of the image parts. The request keeps
// going to the primary model exactly as before, so its personality, tools and
// transport (e.g. Meta AI over WhatsApp) are preserved.
//
// Settings shape (settingsRepo):
//   visionBridge: {
//     enabled: false,
//     pairs: [{ primary: "wameta/auto", eyes: "anthropic/claude-haiku-5.5" }],
//   }

const MAX_IMAGES_PER_REQUEST = 6;
const EYES_TIMEOUT_MS = 180000;

function isImagePart(part) {
  if (!part || typeof part !== "object") return false;
  if (part.type === "image_url" && part.image_url?.url) return true;
  // Anthropic-style block
  if (part.type === "image" && (part.source?.data || typeof part.source === "string")) return true;
  return false;
}

function imagePartUrl(part) {
  if (part.type === "image_url") return part.image_url?.url || "";
  if (part.type === "image") {
    const src = part.source;
    if (typeof src === "string") return src;
    if (src?.data) return `data:${src.media_type || "image/png"};base64,${src.data}`;
  }
  return "";
}

function hasImages(messages) {
  return (messages || []).some(
    (m) => Array.isArray(m?.content) && m.content.some(isImagePart),
  );
}

// One internal chat call to the eyes model. Goes through the full handler so
// credentials, aliases and executors resolve exactly like a normal request;
// options.internal both bypasses the API-key gate and prevents recursion.
async function callEyes(model, messages, log) {
  const { handleChat } = await import("@/sse/handlers/chat.js");
  const { resolveRouterOrigin } = await import("@/shared/utils/publicOrigin.js");
  const request = new Request(`${resolveRouterOrigin()}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model, messages, stream: false }),
  });
  const response = await handleChat(request, null, { internal: true });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`eyes model ${model} failed (${response.status}): ${text.slice(0, 300)}`);
  }
  const json = await response.json().catch(() => null);
  const content = json?.choices?.[0]?.message?.content;
  const text = typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.filter((p) => p?.type === "text").map((p) => p.text).join("\n")
      : "";
  if (!text.trim()) throw new Error(`eyes model ${model} returned no text`);
  return text.trim();
}

function describePrompt(count) {
  const plural = count > 1 ? ` ${count} images` : " an image";
  return (
    `You are acting as the eyes for a text-only AI model that cannot see images.` +
    ` The conversation below contains${plural}. For each image, write a precise,` +
    ` factual description covering: the main subject and setting, notable objects and` +
    ` people (no names unless visible), colors, composition, any visible text quoted` +
    ` verbatim, and anything the model would need to answer questions about it.` +
    ` Number each description ("Image 1:", "Image 2:", ...). Output ONLY the` +
    ` descriptions — no preamble, no advice.`
  );
}

/**
 * Rewrite the request body when the target model has a vision bridge pair and
 * the request carries images.
 * @returns {{ body: object, eyes: string, imageCount: number } | null}
 *   null = no bridge applies (disabled, no pair, no images).
 */
export async function applyVisionBridge(body, modelStr, settings, log) {
  const cfg = settings?.visionBridge;
  if (!cfg?.enabled || !Array.isArray(cfg.pairs) || cfg.pairs.length === 0) return null;
  const pair = cfg.pairs.find((p) => p?.primary && p?.eyes && p.primary === modelStr);
  if (!pair) return null;

  const messages = Array.isArray(body?.messages) ? body.messages : [];
  if (!hasImages(messages)) return null;

  // Flatten every image in the request (cap the count so a 50-image dump cannot
  // burn the eyes model's context in one shot).
  const images = [];
  for (const msg of messages) {
    if (!Array.isArray(msg?.content)) continue;
    for (const part of msg.content) {
      if (isImagePart(part)) {
        const url = imagePartUrl(part);
        if (url) images.push(url);
      }
    }
    if (images.length >= MAX_IMAGES_PER_REQUEST) break;
  }
  if (images.length === 0) return null;
  const picked = images.slice(0, MAX_IMAGES_PER_REQUEST);

  const eyesMessages = [
    {
      role: "user",
      content: [
        ...picked.map((url) => ({ type: "image_url", image_url: { url } })),
        { type: "text", text: describePrompt(picked.length) },
      ],
    },
  ];

  log?.debug?.("VISION_BRIDGE", `Describing ${picked.length} image(s) with ${pair.eyes}`);
  let description;
  try {
    description = await callEyes(pair.eyes, eyesMessages, log);
  } catch (error) {
    // Best-effort: a failed eyes call falls back to the unbridged request, where
    // the capability adapter / normal provider error handling takes over.
    log?.warn?.("VISION_BRIDGE", `Eyes call failed: ${error?.message || error}`);
    return null;
  }

  const inject = (n) =>
    picked.length > 1
      ? description
      : `[Image described by a vision model]\n${description}`;

  const rewritten = {
    ...body,
    messages: messages.map((msg) => {
      if (!Array.isArray(msg?.content) || !msg.content.some(isImagePart)) return msg;
      const rest = msg.content.filter((part) => !isImagePart(part));
      const textParts = rest.filter((p) => p?.type === "text");
      const injection = {
        type: "text",
        text: inject(),
      };
      // Keep the user's own text after the image descriptions so the phrasing
      // of the request reads naturally ("look at this: ..." stays last).
      const content = [injection, ...rest];
      void textParts;
      return { ...msg, content };
    }),
  };
  return { body: rewritten, eyes: pair.eyes, imageCount: picked.length };
}
