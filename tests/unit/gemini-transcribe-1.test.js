import { describe, it, expect } from "vitest";
import gemini from "../../open-sse/providers/registry/gemini.js";

describe("Gemini registry catalog", () => {
  it("lists the Gemini Transcribe 1 family released 10 Dec 2026", () => {
    const ids = gemini.models.map((m) => m.id);
    expect(ids).toContain("gemini-transcribe-1");
    expect(ids).toContain("gemini-transcribe-live-1");
  });

  it("routes gemini-transcribe-1 over the REST stt path (no transport marker)", () => {
    const batch = gemini.models.find((m) => m.id === "gemini-transcribe-1");
    expect(batch.kind).toBe("stt");
    expect(batch.transport).toBeUndefined();
  });

  it("routes gemini-transcribe-live-1 over the gemini-live WebSocket transport", () => {
    const live = gemini.models.find((m) => m.id === "gemini-transcribe-live-1");
    expect(live.kind).toBe("stt");
    expect(live.transport).toBe("gemini-live");
  });
});
