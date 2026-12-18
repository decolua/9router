// Model strength ordering for the Combo editor "Sort" action.
//
// Sort applies health first (alive -> resolves -> untested -> error; dead is
// removed by the caller), then this table inside each health bucket. The table
// is an ordered list of families and variants, strongest first: the FIRST
// matching rule wins, so a variant rule must sit above the generic rule of its
// family.
//
// Three bands, in this order:
//   1. RULES            named chat families, strongest version first
//   2. family fallback  any other model of a known family (a brand new version
//                       must never fall below embeddings)
//   3. UTILITY_RULES    vision/ocr/embedding/rerank/speech/image/video models,
//                       which are the weakest entries of a chat combo
// Ids matching neither band still rank above the utilities; their order inside
// that band follows the parameter count stated in the id.
//
// Only the model identity is ranked. The provider prefix, a region/vendor
// prefix, a release date and a trailing :free / @eu tag are stripped before
// matching, so the same model served by several providers gets the same rank.

const RULES = [
  // ============================================ operator priority families
  // The operator's own routing preference: the strongest of these families
  // first, because they are the ones actually reachable on this install.
  ["DeepSeek V4.1 Pro/Reasoner", /deepseek-v4\.1[^/]*(?:pro|reasoner|thinking)/],
  ["DeepSeek V4.1", /deepseek-v4\.1/],
  ["DeepSeek V4.1 (dsv alias)", /dsv4[.-]?1/],
  ["DeepSeek V4 Pro/Reasoner", /deepseek-v4-(?:pro|reasoner|thinking)/],
  ["DeepSeek V4", /deepseek-v4(?!\.)/],
  ["DeepSeek Chat alias", /deepseek-chat/],
  ["DeepSeek Flash alias", /deepseek-flash/],
  ["DeepSeek Reasoner alias", /deepseek-reasoner/],
  ["MiMo V2.6", /mimo-v2[.-]6(?!.*flash)/],
  ["MiMo V2.6 Flash", /mimo-v2[.-]6-flash/],
  ["MiMo V2.6 (other)", /mimo-v2[.-]6/],
  ["MiMo V2.5", /mimo-v2[.-]5|mimo-v25/],
  ["GLM 5.3 Max", /glm-?5[.-]?3-max/],
  ["GLM 5.3", /glm-?5[.-]?3(?!.*(?:flash|air|fast))/],
  ["GLM 5.3 Flash Max", /glm-?5[.-]?3-?flash-max/],
  ["GLM 5.3 Flash", /glm-?5[.-]?3-?flash/],
  ["GLM 5.3 Fast", /glm-?5[.-]?3-?fast/],
  ["GLM 5.3 Air", /glm-?5[.-]?3-?air/],
  ["GLM 5.3 (other)", /glm-?5[.-]?3/],
  ["GLM Flash latest alias", /glm-flash-latest/],
  ["GLM 5.2", /glm-5[.-]2/],
  ["GLM 5 Flash Max", /glm-5-flash-max/],
  ["GLM 5 Vision", /glm-5v/],
  ["GLM 5", /glm-5(?![\d.-])(?!.*(?:flash|air))/],
  ["GLM 4.7", /glm-4[.-]7/],
  ["GLM 4.6", /glm-4[.-]6/],
  ["GLM 4.5", /glm-4[.-]5/],

  // ==================================================== frontier reasoning
  ["Claude Opus 5.5", /claude-opus-5[.-]5/],
  ["Claude Opus latest alias", /claude-opus-latest/],
  ["Claude Opus 5", /claude-opus-5(?!.*(?:sonnet|haiku))/],
  ["Claude Opus 4.8", /claude-opus-4[.-]8/],
  ["Claude Opus 4.7", /claude-opus-4[.-]7/],
  ["Claude Opus 4.6", /claude-opus-4[.-]6/],
  ["Claude Sonnet latest alias", /claude-sonnet-latest/],
  ["Claude Sonnet 5.5", /claude-sonnet-5[.-]5/],
  ["Claude Sonnet 5", /claude-sonnet-5(?![\d.])/],
  ["Claude Sonnet 4.6", /claude-sonnet-4[.-]6/],
  ["Claude Opus 4.5", /claude-opus-4[.-]5/],
  ["Claude Opus 4", /claude-opus-4/],
  ["Claude Sonnet 4.5", /claude-sonnet-4[.-]5/],
  ["Claude Fable latest alias", /claude-fable-latest/],
  ["Claude Fable 5.1", /claude-fable-5[.-]1/],
  ["Claude Fable 5", /claude-fable-5/],
  ["Claude Mythos 5", /claude-mythos-5/],
  ["Claude Haiku latest alias", /claude-haiku-latest/],
  ["Claude Haiku 5.5", /claude-haiku-5[.-]5/],
  ["Claude Haiku 5", /claude-haiku-5/],
  ["Claude Haiku 4.5", /claude-haiku-4[.-]5/],
  ["Claude Sonnet 3.7", /claude-sonnet-3[.-]7/],
  ["Claude Sonnet 3.5", /claude-sonnet-3[.-]5/],
  ["Claude Haiku 3.5", /claude-haiku-3[.-]5/],
  ["Claude 3 (other)", /claude-(?:opus|sonnet|haiku)-3|claude-3-(?:opus|sonnet|haiku)/],
  ["GPT-6.1 Sol", /gpt-6[.-]1-sol/],
  ["GPT-6.1 Terra", /gpt-6[.-]1-terra/],
  ["GPT-6.1", /gpt-6[.-]1/],
  ["GPT-6 Sol", /gpt-6-sol/],
  ["GPT-6 Astra", /gpt-6-astra/],
  ["GPT-6 Luna/Pro/Turbo", /gpt-6-(?:luna|pro|turbo)/],
  ["GPT-6", /gpt-6(?!.*(?:mini|nano|flash))/],
  ["GPT latest alias", /^gpt-latest$/],
  ["GPT Astra latest alias", /gpt-astra-latest/],
  ["GPT-5.6 Sol latest alias", /gpt-sol-latest/],
  ["GPT-5.6 Terra latest alias", /gpt-terra-latest/],
  ["GPT-5.6 Luna latest alias", /gpt-luna-latest/],
  ["GPT-5.6 Sol", /gpt-5[.-]6-sol/],
  ["GPT-5.6 Terra", /gpt-5[.-]6-terra/],
  ["GPT-5.6 Luna", /gpt-5[.-]6-luna/],
  ["GPT-5.6", /gpt-5[.-]6(?!.*(?:mini|nano))/],
  ["GPT-5.5", /gpt-5[.-]5/],
  ["GPT-5.4", /gpt-5[.-]4/],
  ["GPT-5.3", /gpt-5[.-]3/],
  ["GPT-5.2", /gpt-5[.-]2/],
  ["GPT-5.1", /gpt-5[.-]1/],
  ["GPT-5", /gpt-5(?![\d.-])(?!-?(?:mini|nano|chat))/],
  ["GPT-5 Chat latest alias", /(?:^|-)gpt-chat-latest$|^chat-latest$/],
  ["GPT-5 Fast", /gpt-5-fast/],
  ["o5", /(?:^|[-/])o5(?:$|[-/:])/],
  ["o4", /(?:^|[-/])o4(?:$|[-/:])/],
  ["o3", /(?:^|[-/])o3(?:$|[-/:])/],
  ["Gemini 4 Argon", /gemini-4-argon/],
  ["Gemini Pro latest alias", /gemini-pro-latest/],
  ["Gemini Flash latest alias", /gemini-flash-latest/],
  ["Gemini 3.8 Pro", /gemini-3[.-]8-pro/],
  ["Gemini 3.8 Flash", /gemini-3[.-]8-flash/],
  ["Gemini 3.8", /gemini-3[.-]8/],
  ["Gemini 3.7 Pro", /gemini-3[.-]7-pro/],
  ["Gemini 3.7 Flash", /gemini-3[.-]7-flash/],
  ["Gemini 3.7", /gemini-3[.-]7/],
  ["Gemini 3.6 Flash", /gemini-3[.-]6-flash/],
  ["Gemini 3.6", /gemini-3[.-]6/],
  ["Gemini 3.5 Pro", /gemini-3[.-]5-pro/],
  ["Gemini 3.5 Flash High", /gemini-3[.-]5-flash-high/],
  ["Gemini 3.5 Flash", /gemini-3[.-]5-flash/],
  ["Grok 5", /grok-5/],
  ["Grok latest alias", /grok-latest/],
  ["Grok 4.7", /grok-4[.-]7/],
  ["Grok 4.6", /grok-4[.-]6/],
  ["Grok 4.5", /grok-4[.-]5/],
  ["Grok 4.3", /grok-4[.-]3/],
  ["Grok 4.20", /grok-4[.-]20/],
  ["Grok 4.2", /grok-4[.-]2(?!\d)/],
  ["Grok 4.1", /grok-4[.-]1(?!\d)/],
  ["Grok 4 Fast", /grok-4-fast/],
  ["Grok 4", /grok-4(?:-[0-9]{4})?(?:-|$)/],
  ["Grok Build", /grok-build/],
  ["Qwen 3.8 Max", /qwen-?3[.-]?8-max/],
  ["Qwen Max latest alias", /qwen-max-latest/],
  ["Qwen 3.8", /qwen-?3[.-]?8/],
  ["Qwen 3.7 Max", /qwen-?3[.-]?7-max/],
  ["Qwen 3.7", /qwen-?3[.-]?7/],
  ["Qwen 3.6", /qwen-?3[.-]?6/],
  ["Qwen 3.5 Max", /qwen-?3[.-]?5-max/],
  ["Qwen Plus latest alias", /qwen-plus-latest/],
  ["Qwen 3.5 Plus", /qwen-?3[.-]?5-plus/],
  ["Qwen 3.5", /qwen-?3[.-]?5/],
  ["Qwen3 Max", /qwen3-max/],
  ["Qwen QVQ", /qvq/],
  ["Kimi latest alias", /kimi-latest/],
  ["Kimi K3.1", /kimi-k3[.-]1/],
  ["Kimi K3", /kimi-k3/],
  ["Kimi K3 fast alias", /kimi-fast-latest/],
  ["Kimi K2.7", /kimi-k2[.-]7/],
  ["Kimi K2.6", /kimi-k2[.-]6/],
  ["Kimi K2.5", /kimi-k2[.-]5/],
  ["Kimi for coding", /kimi-for-coding/],
  ["Kimi K2", /kimi-k2/],
  ["Kimi K1.5", /kimi-k1[.-]5/],
  ["MiniMax latest alias", /minimax-latest/],
  ["MiniMax M3.1", /minimax-m3[.-]1/],
  ["MiniMax M3", /minimax-m3(?![\d.])/],
  ["MiniMax M2.7", /minimax-m2[.-]7/],
  ["MiniMax M2.5", /minimax-m2[.-]5/],
  ["MiniMax (other)", /minimax/],
  ["Step 5", /step-5/],
  ["Step 3.7", /step-3[.-]7/],
  ["Step 4", /step-4/],
  ["Step 3", /step-3/],

  // ======================================================= frontier, older
  // Still strong enough to route, but below the current top tier. Listed
  // because the live catalog serves them and an unlisted id would otherwise
  // fall below embeddings.
  ["Gemini 3.1 Pro", /gemini-3[.-]1-pro/],
  ["Gemini 3.1", /gemini-3[.-]1/],
  ["Gemini 3 Pro", /gemini-3(?:[.-]0)?-pro/],
  ["Gemini 3 Flash", /gemini-3(?:[.-]0)?-flash/],
  ["Gemini 3", /gemini-3(?![\d.-])/],
  ["Gemini 2.5 Pro", /gemini-2[.-]5-pro/],
  ["Gemini 2.5 Flash", /gemini-2[.-]5-flash/],
  ["Gemini 2.5", /gemini-2[.-]5/],
  ["Gemini 2.0", /gemini-2[.-]0/],
  ["Gemini Omni", /gemini-omni/],
  ["Gemini Deep Research", /deep-research/],
  ["GPT-5 Pro/Codex", /gpt-5(?:[.-]\d)?-(?:pro|codex|thinking|chat)/],
  ["GPT-5 Pro latest alias", /gpt-pro-latest/],
  ["OpenAI Codex", /(?:^|-)codex(?:-|$)/],
  ["GPT-4.1", /gpt-4[.-]1/],
  ["GPT-4o", /gpt-4o/],
  ["GPT-4 Turbo", /gpt-4-turbo/],
  ["GPT-4", /gpt-4(?!o|\.1|-turbo)/],
  ["o1", /(?:^|[-/])o1(?:$|[-/:])/],
  ["Seed 2.x", /seed-2[.-]/],
  ["Seed 1.x", /seed-1[.-]/],
  ["Seed (other)", /seed/],
  ["Doubao Seed", /doubao-seed/],
  ["Doubao", /doubao/],
  ["Ling", /^ling-/],
  ["Fugu Ultra", /fugu-ultra/],
  ["Fugu Max", /fugu-max/],
  ["Fugu", /fugu/],
  ["Muse Wonder", /muse-wonder/],
  ["Inkling", /inkling/],
  ["Nova Pro", /nova-pro/],
  ["Nova Lite", /nova-(?:2-)?lite/],
  ["Nova", /nova/],
  ["Sonar Pro", /sonar-pro/],
  ["Sonar", /sonar/],
  ["Reka Edge", /reka-edge/],
  ["Reka", /reka/],
  ["Magistral Medium", /magistral-medium/],
  ["Magistral Small", /magistral-small/],
  ["Magistral", /magistral/],
  ["Pixtral Large", /pixtral-large/],
  ["Pixtral", /pixtral/],
  ["Ministral 14B", /ministral-3-14b|ministral-14b/],
  ["Ministral 8B", /ministral-3-8b|ministral-8b/],
  ["Ministral 3B", /ministral-3-3b|ministral-3b/],
  ["Mistral Small 2603", /mistral-small-2603/],
  ["Mistral Small (dated)", /mistral-small-2\d{3}/],

  // ======================================================== strong open mid
  ["DeepSeek V3.2", /deepseek-v3\.2/],
  ["DeepSeek V3.1", /deepseek-v3\.1/],
  ["DeepSeek V3", /deepseek-v3/],
  ["DeepSeek R1", /deepseek-r1/],
  ["GPT-5 Mini latest alias", /gpt-mini-latest/],
  ["GPT-5 Mini", /gpt-5-mini/],
  ["GPT-5 Nano", /gpt-5-nano/],
  ["GPT-OSS 120B", /gpt-oss-120b/],
  ["GPT-OSS 20B", /gpt-oss-20b/],
  ["Gemma 4 31B", /gemma-4-31b/],
  ["Gemma 4 26B", /gemma-4-26b/],
  ["Gemma 4 (other)", /gemma-4/],
  ["Gemma 3 27B", /gemma-3-27b/],
  ["Gemma 3 12B", /gemma-3-12b/],
  ["Gemma 3 4B", /gemma-3-4b/],
  ["Gemma 2", /gemma-2/],
  ["Gemma (other)", /gemma/],
  ["Llama 4 Maverick", /llama-4-maverick/],
  ["Llama 4 Scout", /llama-4-scout/],
  ["Llama 3.3 70B", /llama-3\.3-70b/],
  ["Llama 3.1 Nemotron Ultra 253B", /llama-3\.1-nemotron-ultra-253b/],
  ["Llama 3.1 Nemotron 70B", /llama-3\.1-nemotron-70b/],
  ["Llama 3.1 Nemotron 51B", /llama-3\.1-nemotron-51b/],
  ["Llama 3.1 70B", /llama-3\.1-70b/],
  ["Llama 3.1 8B", /llama-3\.1-8b/],
  ["Llama3 ChatQA 70B", /llama3-chatqa/],
  ["Llama 2 70B", /llama2-70b|llama-2-70b/],
  ["Llama 3 (other)", /llama3|llama-3/],
  ["Mistral Large 3", /mistral-large-3/],
  ["Mistral Medium (dated/latest)", /mistral-medium/],
  ["Mistral Medium 3", /mistral-medium-3/],
  ["Mistral Large 2", /mistral-large-2/],
  ["Mistral Large", /mistral-large/],
  ["Mistral Small 4", /mistral-small-4/],
  ["Mistral Small 3", /mistral-small-3/],
  ["Mistral Small", /mistral-small/],
  ["Mistral Saba", /mistral-saba/],
  ["Mistral 7B", /mistral-7b/],
  ["Mistral Nemo", /mistral-nemo/],
  ["Mistral (other)", /mistral-|mistralai/],
  ["Mixtral 8x22B", /mixtral-8x22b/],
  ["Mixtral", /mixtral/],
  ["Devstral Medium", /devstral-medium/],
  ["Devstral", /devstral/],
  ["Leanstral", /leanstral/],
  ["Codestral", /codestral/],
  ["Command A", /command-a/],
  ["Command R Plus", /command-r-plus/],
  ["Command R", /command-r/],
  ["Qwen3 235B", /qwen3-235b/],
  ["Qwen3 32B", /qwen3-32b/],
  ["Qwen3 14B", /qwen3-14b/],
  ["Qwen3 8B", /qwen3-8b/],
  ["Qwen2.5 72B", /qwen2\.5-72b/],
  ["Nemotron 3 Ultra 550B", /nemotron-3-ultra-550b/],
  ["Nemotron 3.5 Super", /nemotron-3\.5-super/],
  ["Nemotron 3 Super 120B", /nemotron-3-super-120b/],
  ["Nemotron 3.5 Lightning", /nemotron-3\.5-lightning/],
  ["Nemotron 3.5 Bolt", /nemotron-3\.5-bolt/],
  ["Nemotron 3 Nano Omni", /nemotron-3-nano-omni/],
  ["Nemotron Nano 3 30B", /nemotron-nano-3/],
  ["Nemotron 4 340B", /nemotron-4-340b/],
  ["Nemotron 4 (other)", /nemotron-4/],
  ["Muse Spark", /muse-spark/],
  ["Muse Glimmer", /muse-glimmer/],
  ["Granite 3.1", /granite-3\.1/],
  ["Granite 34B Code", /granite-34b-code/],
  ["Granite 8B Code", /granite-8b-code/],
  ["Granite 3 8B", /granite-3\.0-8b/],
  ["Granite 3 3B", /granite-3\.0-3b/],
  ["Granite (other)", /granite/],
  ["Phi-4", /phi-4/],
  ["Phi-3.5 MoE", /phi-3\.5-moe/],
  ["Phi-3", /phi-3/],
  ["StarCoder2", /starcoder2/],
  ["CodeLlama", /codellama/],
  ["CodeGemma", /codegemma/],
  ["DeepSeek Coder", /deepseek-coder/],
  ["Jamba 1.5 Large", /jamba-1\.5-large/],
  ["DBRX", /dbrx/],
  ["Yi Large", /yi-large/],
  ["Ernie", /ernie/],

  // =================================================== niche / specialist
  ["Palmyra Creative", /palmyra-creative/],
  ["Palmyra Fin", /palmyra-fin/],
  ["Palmyra Med", /palmyra-med/],
  ["Poolside Laguna S", /laguna-s/],
  ["Poolside Laguna XS", /laguna-xs/],
  ["North Mini Code", /north-mini-code/],
  ["Dots 3 Note", /dots-3-note/],
  ["LongCat 2.5", /longcat-2\.5/],
  ["Flint 40B", /flint-40b/],
  ["Flint v1.0", /flint-v1\.0/],
  ["Glyph Cluster", /glyph-cluster/],
  ["Xing 4.0", /xing4\.0/],
  ["Beam 1.0", /beam-1\.0/],
  ["Beam Free", /beam-free/],
  ["Iceman Contributor", /iceman-contributor/],
  ["OrcaVerify", /orcaverify/],
  ["Sea Lion", /sea-lion/],
  ["Zamba2", /zamba2/],
  ["Cosmos Reason2", /cosmos-reason2/],
  ["Ising Calibration", /ising-calibration/],
  ["UI-TARS", /ui-tars/],
  ["LFM 2.5", /lfm-2\.5/],

  // ============================================ router / strategy aliases
  // Model ids that are not a model at all: the router picks the real one at
  // request time. They resolve to something strong on this install, but the
  // choice is not guaranteed, so they sit below every named family.
  ["Routing aliases", /^(?:auto|free|cheap|fast|balanced|efficient|frontier|small|custom|standardcompute|synth|synth-code|agent-max|code-max|text-max|model-router|route-llm|summarize|extract|fusion|fusion-mini|exo-free)$/],

  // ================================================ family fallback: any
  // other model of a known chat family. The explicit version rules above win;
  // this band exists so a version that ships tomorrow still outranks
  // embeddings, rerankers and image generators instead of falling past them.
  ["Any other Claude", /claude|(?:^|[-.])(?:opus|sonnet|haiku|fable|mythos)(?:-|$)/],
  ["Any other GPT", /gpt-/, /image|audio|realtime|search|tts|vision|asr|transcribe|live/],
  ["Any other Gemini", /gemini/, /image|tts|audio|live|video|embedding|imagen/],
  ["Any other Grok", /grok/, /imagine|image|video|stt|tts|audio/],
  ["Any other DeepSeek", /deepseek/],
  ["Any other Qwen", /qwen/, /(?:^|-)vl(?:-|$)|omni|asr|tts|audio|image|livetranslate|realtime/],
  ["Any other Kimi", /kimi|(?:^|-)k\d/],
  ["Any other MiniMax", /minimax|(?:^|-)m[123][.-]\d(?:-|$)/],
  ["Any other GLM", /glm/],
  ["Any other MiMo", /mimo/],
  ["Any other Mistral", /mistral|mixtral|magistral|pixtral|devstral|codestral|ministral|voxtral/],
  ["Any other Llama", /llama/],
  ["Any other Gemma", /gemma/],
  ["Any other Nemotron", /nemotron/, /content-safety|guard|parse/],
  ["Any other Command", /command-[ar]/],
  ["Any other Phi", /phi-/],
  ["Any other Granite", /granite/],
  ["Any other Yi", /^yi-/],
  ["Any other Seed/Doubao", /seed|doubao/],
  ["Any other o-series", /(?:^|[-/])o\d(?:$|[-/:])/],

  // ======================================= chat families without a version
  // Legit chat models with no version marker to rank on. They stay above the
  // utilities by name, below every versioned family.
  ["DiffusionGemma", /diffusiongemma/],
  ["LFM 2.5", /lfm-2\.5/],
];

// The tail of a chat combo: models that are useful, but not for talking. They
// rank below every chat model, including the ones the table does not know.
const UTILITY_RULES = [
  ["Vision-language models", /(?:^|[-_.])(?:vl|vision|vlm)(?:[-_.]|$)|moondream|minicpm|internvl|llava|nvclip|(?:^|-)neva|vila|fuyu/],
  ["OCR/document models", /ocr|(?:^|[-_.])(?:paddleocr|parse|donut|deplot|kosmos|fuyu)(?:[-_.]|$)/],
  ["Moderation/safety models", /moderation|content-safety|llama-guard|(?:^|[-_.])guard(?:[-_.]|$)/],
  ["Embedding models", /(?:^|[-_/])(?:embed|embedding|bge|gte|e5|nomic|jina)(?:[-_/]|$)/],
  ["Rerank models", /rerank/],
  ["Speech/TTS models", /(?:^|[-_.])(?:tts|stt|speech|asr|voice|voicechat|studiovoice|transcribe|audio|realtime|live|livetranslate)(?:[-_.]|$)|live[-_]?translate/],
  ["Whisper models", /whisper/],
  ["Image generation", /(?:^|[-_.])(?:image|imagen|nano-banana|seedream|flux|kling|ideogram|mai-image)(?:[-_.]|$)|stable-?diffusion|topazlabs/],
  ["Video generation", /(?:^|[-_.])(?:video|veo|sora|runway|heygen|happyhorse|ray2|lyria|suno)(?:[-_.\d]|$)|wan-v|i2v|t2v|r2v/],
  ["Search/retrieval models", /(?:^|[-_.])(?:search|retrieval)(?:[-_.]|$)/],
  ["Robotics/AV models", /(?:cosmos|streampetr|bevformer|sparsedrive|robotics-er|video-detector|active-speaker)/],
];

// A media marker in the id outranks the family rules: the catalog serves ids
// such as "gemini-3.0-pro-image-preview" or "gpt-5-search-api", which would
// otherwise match their chat family and be sorted as a chat model.
const MEDIA_OVERRIDE_RE = /(?:^|[-_.])(?:image|imagen|veo|sora|tts|stt|asr|whisper|audio|speech|voice|transcribe|realtime|live|livetranslate|search|embed(?:ding)?|rerank|video|vl|vision|vlm|wan-v|flux|seedream|kling|ideogram|nano-banana|lyria|runway|heygen|ray2|topazlabs)(?:[-_.\d]|$)|live[-_]?translate|studiovoice|voicechat|stable-?diffusion|moondream|minicpm|internvl|llava|i2v|t2v|r2v|cosmos|streampetr|bevformer|sparsedrive|active-speaker|content-safety|moderation|llama-guard|ocr|nvclip|(?:^|-)neva|vila|fuyu|kosmos|deplot|riva-translate/;

// Unknown identities land below every known family but above the utilities.
// Inside that band a stated parameter count still separates the entries.
const CHAT_FALLBACK_RANK = 900;
const UTILITY_RANK = 1000;

// Provider prefixes that are never a model family. Written as one pass because
// a catalog id may carry a region, a vendor and a double dash:
// "apac.anthropic.claude-sonnet-4-..." or "anthropic--claude-4.8-opus".
const VENDOR_PREFIX_RE = /^(?:anthropic|openai|google|deepmind|mistralai|nvidia|meta|cohere|databricks|liquid|microsoft|facebook|x-ai|xai|xiaomi|z-ai|moonshot|alibaba|baidu|bytedance|tencent|stepfun|ai21|nousresearch|perplexity|openrouter|amazon|aws|azure|duo-chat|morph|labs)[-.]{1,2}/;

function normalizeModelId(model) {
  let id = String(model || "").trim().toLowerCase();
  // Combo entries arrive as "provider/model" (combo storage) but the model
  // catalog and provider lists use "provider:model". Both must reduce to the
  // bare model name or the same model would rank differently per surface.
  const slash = id.lastIndexOf("/");
  if (slash !== -1) {
    id = id.slice(slash + 1);
  } else {
    const colon = id.lastIndexOf(":");
    if (colon !== -1) id = id.slice(colon + 1);
  }
  // "apac.anthropic.claude-..." / "anthropic--claude-..." / "openai-gpt-56".
  id = id.replace(/^(?:apac|eu|us|global|cn)\./, "");
  id = id.replace(VENDOR_PREFIX_RE, "");
  // "mistral.ministral-3-14b" - the vendor dot form of a family that is also
  // the model name, so it needs its own pass.
  id = id.replace(/^(?:mistral|anthropic|z-ai|xiaomi)\./, "");
  // Deployment suffixes: ":free" (combo tag), "@eu"/"@us" (region),
  // "@default"/"@20251001" (Claude deployment pins).
  id = id.replace(/(?::(?:free|beta|stable|latest|preview|experimental)|@[a-z0-9.-]+)$/g, "");
  // AWS revision suffix, only directly behind a release date. A bare "-v25"
  // is part of the model name (mimo-v25), never a revision.
  id = id.replace(/(-\d{8})-v\d+$/, "$1");
  // Preview/stability markers carry no strength signal.
  id = id.replace(/-(?:preview|experimental|alpha|beta)$/, "");
  // Release dates: "-20250514" (Anthropic) and "-2508" (Mistral).
  id = id.replace(/-\d{8}$/, "").replace(/-\d{4}$/, "");
  // "claude-opus4-8" states the version after the family, without a dash.
  id = id.replace(/^(claude-(?:opus|sonnet|haiku|fable|mythos))(\d)/, "$1-$2");
  // Version separators the catalog mixes freely: "5p3", "2-6", "3_5".
  id = id.replace(/(\d)p(\d)/g, "$1.$2");
  id = id.replace(/(\d)-(\d{1,2})(?!\d)/g, "$1.$2");
  id = id.replace(/(\d)_(\d)/g, "$1.$2");
  // "claude-4.8-opus" is the same model as "claude-opus-4.8".
  id = id.replace(/^claude-(\d+(?:\.\d+)?)-(opus|sonnet|haiku|fable|mythos)/, "claude-$2-$1");
  // "duo-chat-opus-5.5" is a Claude with the provider prefix stripped.
  id = id.replace(/^(opus|sonnet|haiku|fable|mythos)-/, "claude-$1-");
  // "gpt-56-sol" is the regional alias of "gpt-5.6-sol".
  id = id.replace(/^gpt-([56])(\d)(?![\d.])/, "gpt-$1.$2");
  // "qwen-3.8-max" and "qwen3.8-max" are the same id.
  id = id.replace(/^qwen-(\d)/, "qwen$1");
  return id;
}

function paramBillions(normalizedId) {
  const sizes = [...normalizedId.matchAll(/(\d+(?:\.\d+)?)b(?![a-z0-9])/g)]
    .map((match) => Number.parseFloat(match[1]))
    .filter((value) => Number.isFinite(value) && value > 0);
  return sizes.length ? Math.max(...sizes) : 0;
}

/**
 * Strength rank of a model id. Smaller is stronger; equal ranks mean the
 * models belong to the same family and are separated by parameter count,
 * latency, then their previous order.
 * @param {string} model canonical combo entry (provider/model or bare name)
 * @returns {number}
 */
export function modelStrengthRank(model) {
  const id = normalizeModelId(model);
  // A media/utility identity never competes with chat models, whatever family
  // its name borrows ("gemini-3.0-pro-image-preview", "gpt-5-search-api").
  if (MEDIA_OVERRIDE_RE.test(id)) return UTILITY_RANK + utilityRuleIndex(id);
  for (let index = 0; index < RULES.length; index += 1) {
    const rule = RULES[index];
    if (rule[1].test(id) && !(rule[2] && rule[2].test(id))) return index;
  }
  // Unknown but chat-shaped: above every utility, below every named family.
  // A stated parameter count still separates them inside the band.
  const size = paramBillions(id);
  if (size >= 200) return CHAT_FALLBACK_RANK - 14;
  if (size >= 70) return CHAT_FALLBACK_RANK - 10;
  if (size >= 30) return CHAT_FALLBACK_RANK - 6;
  if (size >= 16) return CHAT_FALLBACK_RANK - 3;
  if (size > 0 && size <= 4) return CHAT_FALLBACK_RANK + 3;
  return CHAT_FALLBACK_RANK;
}

function utilityRuleIndex(id) {
  for (let index = 0; index < UTILITY_RULES.length; index += 1) {
    if (UTILITY_RULES[index][1].test(id)) return index;
  }
  return 0;
}

/**
 * Compare two combo entries by model strength only.
 * @returns {number} <0 when a is stronger than b
 */
export function compareModelStrength(a, b) {
  const rankA = modelStrengthRank(a);
  const rankB = modelStrengthRank(b);
  if (rankA !== rankB) return rankA - rankB;
  const sizeA = paramBillions(normalizeModelId(a));
  const sizeB = paramBillions(normalizeModelId(b));
  if (sizeA !== sizeB) return sizeB - sizeA;
  return 0;
}

/**
 * Health bucket order used by Sort. Dead is last so a caller that did not
 * strip dead entries still keeps them out of the way.
 * @param {string|undefined} state one of alive/unprobed/unchecked/error/dead
 */
export function healthStateOrder(state) {
  if (state === "alive") return 0;
  if (state === "unprobed") return 1;
  if (!state || state === "unchecked") return 2;
  if (state === "error") return 3;
  if (state === "dead") return 4;
  return 3;
}

/**
 * Full Sort ordering: health bucket first, model strength inside the bucket,
 * fastest measured model first among equals, previous position as the last
 * deterministic tiebreak.
 *
 * @param {string[]} models combo model entries
 * @param {Record<string, {state?: string, latencyMs?: number}>} health
 *        model -> probe verdict
 * @returns {string[]} a new ordered array; the input is not mutated
 */
export function sortComboModels(models, health = {}) {
  const verdicts = health && typeof health === "object" ? health : {};
  return models
    .map((model, index) => ({ model, index }))
    .sort((left, right) => {
      const orderLeft = healthStateOrder(verdicts[left.model]?.state);
      const orderRight = healthStateOrder(verdicts[right.model]?.state);
      if (orderLeft !== orderRight) return orderLeft - orderRight;

      const strength = compareModelStrength(left.model, right.model);
      if (strength !== 0) return strength;

      const latencyLeft = Math.max(0, Number(verdicts[left.model]?.latencyMs) || 0);
      const latencyRight = Math.max(0, Number(verdicts[right.model]?.latencyMs) || 0);
      if (latencyLeft !== latencyRight) {
        if (!latencyLeft) return 1;
        if (!latencyRight) return -1;
        return latencyLeft - latencyRight;
      }
      return left.index - right.index;
    })
    .map((row) => row.model);
}

export const MODEL_PRIORITY_RULE_COUNT = RULES.length;
