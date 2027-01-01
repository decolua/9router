import { beforeEach, describe, expect, it, vi } from "vitest";

import REGISTRY from "../../open-sse/providers/registry/index.js";
import { PROVIDER_MEDIA } from "../../open-sse/providers/index.js";
import { FORMAT_HANDLERS } from "../../open-sse/handlers/ttsProviders/genericFormats.js";
import { synthesizeViaConfig } from "../../open-sse/handlers/ttsProviders/index.js";
import { handleTtsCore } from "../../open-sse/handlers/ttsCore.js";
import { AI_PROVIDERS } from "@/shared/constants/providers";

const AUDIO = new Uint8Array(256).fill(7);

function okResponse() {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "audio/mpeg" }),
    arrayBuffer: async () => AUDIO.buffer,
  };
}

describe("Fish Audio TTS provider", () => {
  const entry = REGISTRY.find((e) => e.id === "fish-audio");

  it("is registered as a TTS-only apikey provider", () => {
    expect(entry).toBeDefined();
    expect(entry.category).toBe("apikey");
    expect(entry.serviceKinds).toEqual(["tts"]);
    expect(PROVIDER_MEDIA["fish-audio"]?.ttsConfig?.baseUrl).toBe("https://api.fish.audio/v1/tts");
  });

  it("is visible to the generic dispatcher, which reads AI_PROVIDERS", () => {
    // synthesizeViaConfig() looks the provider up here, not in PROVIDER_MEDIA.
    expect(AI_PROVIDERS["fish-audio"]?.ttsConfig?.format).toBe("fish-audio");
    expect(typeof FORMAT_HANDLERS["fish-audio"]).toBe("function");
  });

  it("lists both S3 tiers and retains the legacy model IDs", () => {
    const ids = (entry.ttsConfig.models || []).map((m) => m.id);
    expect(ids).toEqual(["s3-pro-free", "s3-pro", "s2.1-pro-free", "s2.1-pro", "s2-pro", "s1"]);
  });

  it("keeps registry ids and aliases unique", () => {
    const ids = REGISTRY.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    const aliases = REGISTRY.map((e) => e.alias).filter(Boolean);
    expect(new Set(aliases).size).toBe(aliases.length);
  });
});

describe("Fish Audio TTS request shape", () => {
  const handler = FORMAT_HANDLERS["fish-audio"];
  let fetchMock;

  beforeEach(() => {
    fetchMock = vi.fn(async () => okResponse());
    global.fetch = fetchMock;
  });

  const callArgs = () => {
    const [url, init] = fetchMock.mock.calls.at(-1);
    return { url, init, body: JSON.parse(init.body) };
  };

  it("sends the model as an HTTP header, not in the body", async () => {
    await handler({
      baseUrl: "https://api.fish.audio/v1/tts",
      apiKey: "sk-test",
      text: "xin chào",
      modelId: "s1",
      voiceId: "",
    });

    const { url, init, body } = callArgs();
    expect(url).toBe("https://api.fish.audio/v1/tts");
    expect(init.headers.model).toBe("s1");
    expect(init.headers.Authorization).toBe("Bearer sk-test");
    expect(body).toEqual({ text: "xin chào", format: "mp3" });
  });

  it("maps the voice onto reference_id, and omits it when unset", async () => {
    await handler({ baseUrl: "u", apiKey: "k", text: "t", modelId: "s1", voiceId: "voice-abc" });
    expect(callArgs().body.reference_id).toBe("voice-abc");

    await handler({ baseUrl: "u", apiKey: "k", text: "t", modelId: "s1", voiceId: "" });
    expect(callArgs().body).not.toHaveProperty("reference_id");
  });

  it("defaults to the free model when none is given", async () => {
    await handler({ baseUrl: "u", apiKey: "k", text: "t", modelId: "", voiceId: "" });
    expect(callArgs().init.headers.model).toBe("s3-pro-free");
  });

  it("returns base64 audio with its format", async () => {
    const out = await handler({ baseUrl: "u", apiKey: "k", text: "t", modelId: "s1", voiceId: "" });
    expect(out.format).toBe("mp3");
    expect(typeof out.base64).toBe("string");
    expect(out.base64.length).toBeGreaterThan(0);
  });

  it("surfaces the upstream error message", async () => {
    global.fetch = vi.fn(async () => ({
      ok: false,
      status: 402,
      text: async () => JSON.stringify({ message: "Insufficient credit" }),
    }));

    await expect(
      handler({ baseUrl: "u", apiKey: "k", text: "t", modelId: "s1", voiceId: "" }),
    ).rejects.toThrow("Insufficient credit");
  });
});

describe("Fish Audio via the config-driven dispatcher (issue #5987)", () => {
  let fetchMock;

  beforeEach(() => {
    fetchMock = vi.fn(async () => okResponse());
    global.fetch = fetchMock;
  });

  const callArgs = () => {
    const [url, init] = fetchMock.mock.calls.at(-1);
    return { url, init, body: JSON.parse(init.body) };
  };

  it.each(["s3-pro", "s3-pro-free"])("routes %s by header and keeps the voice separate", async (model) => {
    await synthesizeViaConfig("fish-audio", "hello", model, { apiKey: "sk-test" });
    expect(callArgs().init.headers.model).toBe(model);
    expect(callArgs().body).not.toHaveProperty("reference_id");

    await synthesizeViaConfig("fish-audio", "hello", model, { apiKey: "sk-test" }, { voice: "voice-abc" });
    expect(callArgs().init.headers.model).toBe(model);
    expect(callArgs().body.reference_id).toBe("voice-abc");
  });

  it.each(["s2.1-pro", "s2-pro", "s1"])("keeps the explicit %s header unchanged", async (model) => {
    await synthesizeViaConfig("fish-audio", "hello", model, { apiKey: "sk-test" });
    expect(callArgs().init.headers.model).toBe(model);
    expect(callArgs().body).not.toHaveProperty("reference_id");
  });

  it("routes the former free ID to S3 Free without using it as a voice", async () => {
    // fish-audio models live in ttsConfig.models, not PROVIDER_MODELS, so the
    // dispatcher must learn them from the config — otherwise parseModelVoice
    // falls through to using the model id itself as the voice id.
    await synthesizeViaConfig("fish-audio", "hello", "s2.1-pro-free", { apiKey: "sk-test" });

    const { init, body } = callArgs();
    expect(init.headers.model).toBe("s3-pro-free");
    expect(body).not.toHaveProperty("reference_id");
  });

  it("passes options.voice through as reference_id", async () => {
    await synthesizeViaConfig(
      "fish-audio", "hello", "s2.1-pro-free", { apiKey: "sk-test" }, { voice: "voice-abc" },
    );

    expect(callArgs().body.reference_id).toBe("voice-abc");
    expect(callArgs().init.headers.model).toBe("s3-pro-free");
  });

  it("keeps the model/voice segment ahead of options.voice", async () => {
    await synthesizeViaConfig(
      "fish-audio", "hello", "s2.1-pro-free/voice-in-model", { apiKey: "sk-test" }, { voice: "voice-in-body" },
    );

    expect(callArgs().body.reference_id).toBe("voice-in-model");
    expect(callArgs().init.headers.model).toBe("s3-pro-free");
  });

  it("handleTtsCore forwards the request body voice to the dispatcher", async () => {
    const result = await handleTtsCore({
      provider: "fish-audio",
      model: "s2.1-pro-free",
      input: "hello",
      credentials: { apiKey: "sk-test" },
      options: { voice: "voice-abc" },
    });

    expect(result.success).toBe(true);
    expect(callArgs().init.headers.model).toBe("s3-pro-free");
    expect(callArgs().body.reference_id).toBe("voice-abc");
  });
});
