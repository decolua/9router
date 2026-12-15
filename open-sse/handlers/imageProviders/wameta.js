// Meta AI (WhatsApp) image adapter — delegates to the executor, which proxies
// to the wa-metaai sidecar. Image generation rides the chat transport: the bot
// replies "Your image is ready" plus a separate imageMessage that the sidecar
// inlines as a markdown data URL; this adapter extracts it and reshapes it into
// the OpenAI images payload.
import { nowSec } from "./_base.js";
import { getExecutor } from "../../executors/index.js";

const IMAGE_MARKUP = /!\[[^\]]*\]\(data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)\)/g;

export default {
  useExecutor: true,

  // Stubs - required by imageGenerationCore interface but unused with useExecutor
  buildUrl: () => "",
  buildHeaders: () => ({}),
  buildBody: () => ({}),
  normalize: (responseBody) => responseBody,

  async executeViaExecutor(model, body, credentials, log) {
    void credentials; // the sidecar owns the WhatsApp session
    const executor = getExecutor("wameta");
    if (!executor) throw new Error("Meta AI executor not found");
    const n = Math.max(1, Math.min(4, Number(body.n) || 1));
    const prompt = String(body.prompt || "").trim();
    if (!prompt) throw new Error("Meta AI image request needs a prompt");

    const { response } = await executor.execute({
      model,
      body: { messages: [{ role: "user", content: prompt }], stream: false },
      stream: false,
      log,
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new Error(`Meta AI image request failed (${response.status}): ${text.slice(0, 200)}`);
    }
    const json = await response.json().catch(() => null);
    const content = json?.choices?.[0]?.message?.content || "";

    const images = [];
    let m;
    while ((m = IMAGE_MARKUP.exec(content)) !== null) {
      images.push({ mime: m[1], b64: m[2] });
      if (images.length >= n) break;
    }
    if (!images.length) {
      const text = content.trim().slice(0, 300);
      throw new Error(`Meta AI did not return an image${text ? `: ${text}` : ""}`);
    }
    return {
      created: nowSec(),
      data: images.map((im) => ({
        b64_json: im.b64,
        mime_type: im.mime,
        url: `data:${im.mime};base64,${im.b64}`,
      })),
    };
  },
};
