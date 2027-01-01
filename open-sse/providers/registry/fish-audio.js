// Fish Audio TTS — the model id travels in an HTTP `model` header rather than the
// JSON body, and the voice is a reference_id (a cloned or preset voice model).
export const fishFreeModel = "s3-pro-free";
export const legacyFishFreeModel = "s2.1-pro-free";

export default {
  id: "fish-audio",
  alias: "fish",
  display: {
    name: "Fish Audio",
    icon: "record_voice_over",
    color: "#1E9BF0",
    textIcon: "FA",
    website: "https://fish.audio",
    notice: {
      apiKeyUrl: "https://fish.audio/app/api-keys/",
    },
  },
  category: "apikey",
  authType: "apikey",
  serviceKinds: ["tts"],
  ttsConfig: {
    baseUrl: "https://api.fish.audio/v1/tts",
    authType: "apikey",
    authHeader: "bearer",
    format: "fish-audio",
    models: [
      // https://docs.fish.audio/developer-guide/models-pricing/models/s3-pro
      { id: fishFreeModel, name: "S3 Pro Free" },
      { id: "s3-pro", name: "S3 Pro" },
      { id: legacyFishFreeModel, name: "S2.1 Pro Free (S3 Pro Free alias)" },
      { id: "s2.1-pro", name: "S2.1 Pro" },
      { id: "s2-pro", name: "S2 Pro" },
      { id: "s1", name: "S1 (served by S3 Pro)" },
    ],
  },
};
