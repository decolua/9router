import { FormData } from "undici";
import { nativeError, nativeModelRequest } from "../services/nativeModelRequest.js";

const endpoint = "https://api.elevenlabs.io/v1/audio-isolation";
const model = "audio-isolation";

export function isolateAudio(request, stream) {
  return nativeModelRequest(request, "elevenlabs", async () => {
    const form = await request.formData();
    const audio = form.get("audio");
    const format = form.get("file_format") ?? "other";
    if (!(audio instanceof Blob) || !audio.size || form.getAll("audio").length !== 1) {
      return nativeError(400, "Provide one non-empty audio file");
    }
    if (!["other", "pcm_s16le_16"].includes(format) || (format === "pcm_s16le_16" && audio.size % 2)) {
      return nativeError(400, "Expected encoded audio or 16-bit mono PCM at 16 kHz");
    }
    const body = new FormData();
    body.set("file_format", format);
    body.set("audio", audio, audio.name || "audio.wav");
    return {
      requested: "elevenlabs/" + model, model, url: endpoint + (stream ? "/stream" : ""), body,
      authorize: account => account.apiKey && { "xi-api-key": account.apiKey },
      accept(result, type, headers) {
        if (!result.body || !(type?.startsWith("audio/") || type === "application/octet-stream")) return null;
        return new Response(result.body, { headers: {
          ...headers, "Content-Type": type, "X-Content-Type-Options": "nosniff",
        } });
      },
    };
  });
}
