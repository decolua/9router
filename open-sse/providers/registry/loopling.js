// Video only. Speaks OpenRouter's video shape (POST /videos → { id, status }, GET /videos/{id}).
// Docs: https://loopling.ai/developers/docs
export default {
  id: "loopling",
  alias: "loopling",
  display: {
    name: "loopling",
    icon: "movie",
    color: "#BBFF00",
    textIcon: "LL",
    website: "https://loopling.ai/developers",
    notice: {
      text: "Text to video and image to video. Every clip is charged to the loopling balance behind your key.",
      apiKeyUrl: "https://loopling.ai/developers/keys",
    },
  },
  category: "apikey",
  authType: "apikey",
  transport: {
    // Not a chat endpoint: it keeps a stray chat call, and the key in it, on this host.
    baseUrl: "https://loopling.ai/v1/videos",
    // /v1/models is public, so it cannot tell a bad key from a good one.
    validateUrl: "https://loopling.ai/v1/key",
  },
  // `image` is the first frame; `frame_images` takes a first and a last one.
  models: [
    { id: "seedance-2.6", name: "Seedance 2.6", params: ["duration","aspect_ratio","resolution","seed","generate_audio","image","frame_images","input_references"], kind: "video" },
    { id: "seedance-2.6-flash", name: "Seedance 2.6 Flash", params: ["duration","aspect_ratio","resolution","seed","generate_audio","image","frame_images","input_references"], kind: "video" },
    { id: "seedance-2.5", name: "Seedance 2.5", params: ["duration","aspect_ratio","resolution","seed","generate_audio","image","frame_images","input_references"], kind: "video" },
    { id: "seedance-2.5-flash", name: "Seedance 2.5 Flash", params: ["duration","aspect_ratio","resolution","seed","generate_audio","image","frame_images","input_references"], kind: "video" },
    { id: "happywan", name: "HappyWan", params: ["duration","aspect_ratio","resolution","seed","generate_audio","image","frame_images","input_references"], kind: "video" },
    { id: "wan-3.0", name: "Wan 3.0", params: ["duration","aspect_ratio","resolution","seed","generate_audio","image","frame_images","input_references"], kind: "video" },
    { id: "magi-2.5", name: "MAGI-2.5", params: ["duration","aspect_ratio","resolution","seed","input_references"], kind: "video" },
    { id: "magi-2", name: "MAGI-2", params: ["duration","aspect_ratio","resolution","seed","input_references"], kind: "video" },
    { id: "kling-4.5", name: "Kling 4.5", params: ["duration","aspect_ratio","resolution","seed","image","frame_images"], kind: "video" },
    { id: "kling-4.0", name: "Kling 4.0", params: ["duration","aspect_ratio","resolution","seed","generate_audio","image","frame_images","input_references"], kind: "video" },
    { id: "pixverse-v7", name: "PixVerse V7", params: ["duration","aspect_ratio","resolution","seed","generate_audio","image","input_references"], kind: "video" },
    { id: "omni-1.2-flash", name: "Gemini Omni 1.2 Flash", params: ["duration","aspect_ratio","resolution","seed","image","frame_images","input_references"], kind: "video" },
    { id: "seedance-2.0-mini", name: "Seedance 2.0 Mini", params: ["duration","aspect_ratio","resolution","seed","generate_audio","image","frame_images","input_references"], kind: "video" },
    { id: "seedance-2.0", name: "Seedance 2.0", params: ["duration","aspect_ratio","resolution","seed","generate_audio","image","frame_images","input_references"], kind: "video" },
    { id: "seedance-2.0-fast", name: "Seedance 2.0 Fast", params: ["duration","aspect_ratio","resolution","seed","generate_audio","image","frame_images","input_references"], kind: "video" },
  ],
  serviceKinds: ["video"],
  videoConfig: { baseUrl: "https://loopling.ai/v1/videos" },
};
