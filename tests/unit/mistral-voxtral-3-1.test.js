import { describe, it, expect } from "vitest";
import mistral from "../../open-sse/providers/registry/mistral.js";

describe("Mistral registry catalog", () => {
  it("lists the four Voxtral 3.1 models (Public Preview, 21 Dec 2026)", () => {
    const ids = mistral.models.map((m) => m.id);
    expect(ids).toContain("voxtral-mini-transcribe-3-1");
    expect(ids).toContain("voxtral-small-transcribe-3-1");
    expect(ids).toContain("voxtral-mini-transcribe-realtime-3-1");
    expect(ids).toContain("voxtral-mini-tts-3-1");
  });

  it("marks the transcribe models as stt and the tts model as tts", () => {
    const kind = (id) => mistral.models.find((m) => m.id === id).kind;
    expect(kind("voxtral-mini-transcribe-3-1")).toBe("stt");
    expect(kind("voxtral-small-transcribe-3-1")).toBe("stt");
    expect(kind("voxtral-mini-transcribe-realtime-3-1")).toBe("stt");
    expect(kind("voxtral-mini-tts-3-1")).toBe("tts");
  });

  it("exposes stt and tts service kinds with OpenAI-compatible configs", () => {
    expect(mistral.serviceKinds).toContain("stt");
    expect(mistral.serviceKinds).toContain("tts");
    expect(mistral.sttConfig.baseUrl).toBe("https://api.mistral.ai/v1/audio/transcriptions");
    expect(mistral.sttConfig.format).toBe("openai");
    expect(mistral.ttsConfig.baseUrl).toBe("https://api.mistral.ai/v1/audio/speech");
    expect(mistral.ttsConfig.format).toBe("openai");
  });
});
