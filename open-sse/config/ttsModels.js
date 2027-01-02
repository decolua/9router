import { GOOGLE_TTS_LANGUAGES } from "./googleTtsLanguages.js";

// ── Voice definitions (DRY — reused across providers) ──────────────────────
const VOICES = {
  alloy:   { id: "alloy",   name: "Alloy" },
  ash:     { id: "ash",     name: "Ash" },
  ballad:  { id: "ballad",  name: "Ballad" },
  cedar:   { id: "cedar",   name: "Cedar" },
  coral:   { id: "coral",   name: "Coral" },
  echo:    { id: "echo",    name: "Echo" },
  fable:   { id: "fable",   name: "Fable" },
  marin:   { id: "marin",   name: "Marin" },
  nova:    { id: "nova",    name: "Nova" },
  onyx:    { id: "onyx",    name: "Onyx" },
  sage:    { id: "sage",    name: "Sage" },
  shimmer: { id: "shimmer", name: "Shimmer" },
  verse:   { id: "verse",   name: "Verse" },
};

const v = (...keys) => keys.map((k) => ({ ...VOICES[k], type: "tts" }));

// 9 voices for tts-1 / tts-1-hd
const VOICES_STANDARD = v("alloy", "ash", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer");
// 13 voices for gpt-4o-mini-tts
const VOICES_FULL = v("alloy", "ash", "ballad", "cedar", "coral", "echo", "fable", "marin", "nova", "onyx", "sage", "shimmer", "verse");

// Gemini prebuilt voices (30 voices, multi-language auto-detect)
const GEMINI_VOICES = [
  "Zephyr", "Puck", "Charon", "Kore", "Fenrir", "Leda", "Orus", "Aoede",
  "Callirrhoe", "Autonoe", "Enceladus", "Iapetus", "Umbriel", "Algieba",
  "Despina", "Erinome", "Algenib", "Rasalgethi", "Laomedeia", "Achernar",
  "Alnilam", "Schedar", "Gacrux", "Pulcherrima", "Achird", "Zubenelgenubi",
  "Vindemiatrix", "Sadachbia", "Sadaltager", "Sulafat",
].map((id) => ({ id, name: id, type: "tts" }));

// Xiaomi MiMo preset voices (from https://mimo.mi.com/docs/zh-CN/quick-start/usage-guide/audio/speech-synthesis-v2.5).
// Voice id is passed via `audio.voice`; `mimo_default` = default (冰糖 on CN cluster, Mia elsewhere).
// Voices are language-independent — the spoken language is a separate hint, not bound to the voice.
const MIMO_VOICES = [
  { id: "mimo_default", name: "mimo_default" },
  { id: "冰糖",           name: "冰糖" },
  { id: "茉莉",           name: "茉莉" },
  { id: "苏打",           name: "苏打" },
  { id: "白桦",           name: "白桦" },
  { id: "Mia",           name: "Mia" },
  { id: "Chloe",         name: "Chloe" },
  { id: "Milo",          name: "Milo" },
  { id: "Dean",          name: "Dean" },
].map((v) => ({ type: "tts", ...v }));

// Gradium Phonon voices supported natively by Ollama (phonon / phonon:latest)
const PHONON_VOICES_FULL = [
  { id: "default",                    name: "Default (Neutral)" },
  // US English Female
  { id: "Zoey",                       name: "Zoey (US Female)" },
  { id: "Juniper",                    name: "Juniper (US Female)" },
  { id: "Everly",                     name: "Everly (US Female)" },
  { id: "Harper",                     name: "Harper (US Female)" },
  { id: "Hadley",                     name: "Hadley (US Female)" },
  { id: "Delia",                      name: "Delia (US Female)" },
  // US English Male
  { id: "Easton",                     name: "Easton (US Male)" },
  { id: "Micah",                      name: "Micah (US Male)" },
  { id: "Trevor",                     name: "Trevor (US Male)" },
  { id: "Russell",                    name: "Russell (US Male)" },
  { id: "Preston",                    name: "Preston (US Male)" },
  { id: "Miles",                      name: "Miles (US Male)" },
  // UK English Female
  { id: "Maeve",                      name: "Maeve (UK Female)" },
  { id: "Freya",                      name: "Freya (UK Female)" },
  { id: "Pippa",                      name: "Pippa (UK Female)" },
  { id: "Elodie-Rose",                name: "Elodie-Rose (UK Female)" },
  { id: "Imogen",                     name: "Imogen (UK Female)" },
  { id: "Lottie",                     name: "Lottie (UK Female)" },
  { id: "Bryony",                     name: "Bryony (UK Female)" },
  // UK English Male
  { id: "Alfie",                      name: "Alfie (UK Male)" },
  { id: "Hugh",                       name: "Hugh (UK Male)" },
  { id: "Edwin",                      name: "Edwin (UK Male)" },
  { id: "Spencer",                    name: "Spencer (UK Male)" },
  { id: "Toby",                       name: "Toby (UK Male)" },
  { id: "Teddy",                      name: "Teddy (UK Male)" },
  // Character Voices
  { id: "Azgorath",                   name: "Azgorath (Character)" },
  { id: "Captain Silas Blackwater",   name: "Captain Silas (Character)" },
  { id: "Fairy Godmother",            name: "Fairy Godmother (Character)" },
  { id: "Fennick the Young Elf",      name: "Fennick Elf (Character)" },
  { id: "Grub the Ogre",              name: "Grub the Ogre (Character)" },
  { id: "Master Aldric",              name: "Master Aldric (Character)" },
  { id: "Morwenna of the Deep",       name: "Morwenna (Character)" },
  { id: "Old Mortlake",               name: "Old Mortlake (Character)" },
  { id: "Sir Bramwell",               name: "Sir Bramwell (Character)" },
  { id: "The Snow Queen",             name: "Snow Queen (Character)" },
  { id: "The Thing Under the Stairs", name: "Thing Under Stairs (Character)" },
  { id: "Vyrmathrax the Ancient",     name: "Vyrmathrax (Character)" },
].map((v) => ({ ...v, type: "tts" }));

const PHONON_DEFAULT_VOICE = [
  { id: "default", name: "Default", type: "tts" },
];

// ── TTS Config (config-driven, single source of truth) ─────────────────────
// Voice IDs advertised by OpenRouter's speech models API.
const OPENROUTER_ELEVENLABS_VOICES = [
  "george", "sarah", "adam", "alice", "bella", "bill", "brian", "callum",
  "charlie", "chris", "daniel", "eric", "harry", "jessica", "laura", "liam",
  "lily", "matilda", "river", "roger", "will",
].map(id => ({ id, name: id[0].toUpperCase() + id.slice(1), type: "tts" }));

// https://elevenlabs.io/docs/eleven-api/guides/how-to/text-to-speech/migrate-from-openai
const ELEVENLABS_SPEED_RANGE = { min: 0.7, max: 1.2 };

export const TTS_MODELS_CONFIG = {
  openai: {
    models: [
      { id: "gpt-4o-mini-tts", name: "GPT-4o Mini TTS", type: "tts" },
      { id: "tts-1-hd",        name: "TTS-1 HD",        type: "tts" },
      { id: "tts-1",           name: "TTS-1",           type: "tts" },
    ],
    voices: {
      "gpt-4o-mini-tts": VOICES_FULL,
      "tts-1":           VOICES_STANDARD,
      "tts-1-hd":        VOICES_STANDARD,
    },
    // Flat voice list (all unique voices) for backward compat
    allVoices: VOICES_FULL,
  },
  openrouter: {
    models: [
      { id: "elevenlabs/eleven-v4-turbo", name: "Eleven v4 Turbo", type: "tts" },
      { id: "fish-audio/drama-3", name: "Fish Audio Drama 3", type: "tts" },
      { id: "openai/gpt-4o-mini-tts", name: "GPT-4o Mini TTS", type: "tts" },
      { id: "openai/tts-1-hd",        name: "TTS-1 HD",        type: "tts" },
      { id: "openai/tts-1",           name: "TTS-1",           type: "tts" },
    ],
    voices: {
      "elevenlabs/eleven-v4-turbo": OPENROUTER_ELEVENLABS_VOICES,
      "fish-audio/drama-3": [],
      "openai/gpt-4o-mini-tts": VOICES_FULL,
      "openai/tts-1":           VOICES_STANDARD,
      "openai/tts-1-hd":        VOICES_STANDARD,
    },
    allVoices: VOICES_FULL,
  },
  elevenlabs: {
    // GA models only (ids per https://elevenlabs.io/docs/overview/models). Deprecated
    // turbo_v2/v2_5 and monolingual_v1 stay callable by id but are no longer offered.
    models: [
      { id: "eleven_v4",              name: "Eleven v4 (Best quality)",   type: "tts" },
      { id: "eleven_v4_turbo",        name: "Eleven v4 Turbo (Realtime)", type: "tts" },
      { id: "eleven_flash_v2_5",      name: "Flash v2.5 (Fastest, cheap)", type: "tts", speedRange: ELEVENLABS_SPEED_RANGE },
      { id: "eleven_flash_v2",        name: "Flash v2 (English)",         type: "tts", speedRange: ELEVENLABS_SPEED_RANGE },
      { id: "eleven_multilingual_v2", name: "Multilingual v2 (Stable)",   type: "tts", speedRange: ELEVENLABS_SPEED_RANGE },
      { id: "eleven_v3",              name: "Eleven v3 (Previous gen)",   type: "tts" },
    ],
    // voices come from API, not hardcoded
  },
  "edge-tts": {
    defaults: [
      { id: "en-US-AriaNeural",    name: "Aria (en-US)",    type: "tts" },
      { id: "en-US-GuyNeural",     name: "Guy (en-US)",     type: "tts" },
      { id: "en-GB-SoniaNeural",   name: "Sonia (en-GB)",   type: "tts" },
      { id: "vi-VN-HoaiMyNeural",  name: "Hoai My (vi-VN)", type: "tts" },
      { id: "vi-VN-NamMinhNeural", name: "Nam Minh (vi-VN)", type: "tts" },
      { id: "zh-CN-XiaoxiaoNeural", name: "Xiaoxiao (zh-CN)", type: "tts" },
      { id: "zh-CN-YunxiNeural",   name: "Yunxi (zh-CN)",   type: "tts" },
      { id: "fr-FR-DeniseNeural",  name: "Denise (fr-FR)",  type: "tts" },
      { id: "de-DE-KatjaNeural",   name: "Katja (de-DE)",   type: "tts" },
      { id: "ja-JP-NanamiNeural",  name: "Nanami (ja-JP)",  type: "tts" },
      { id: "ko-KR-SunHiNeural",   name: "SunHi (ko-KR)",   type: "tts" },
    ],
  },
  "local-device": {
    defaults: [
      { id: "default", name: "System Default Voice", type: "tts" },
    ],
  },
  "google-tts": {
    defaults: GOOGLE_TTS_LANGUAGES,
  },
  gemini: {
    models: [
      { id: "gemini-3.1-flash-tts-preview", name: "Gemini 3.1 Flash TTS", type: "tts" },
      { id: "gemini-2.5-flash-preview-tts", name: "Gemini 2.5 Flash TTS", type: "tts" },
      { id: "gemini-2.5-pro-preview-tts",   name: "Gemini 2.5 Pro TTS",   type: "tts" },
    ],
    voices: {
      "gemini-3.1-flash-tts-preview": GEMINI_VOICES,
      "gemini-2.5-flash-preview-tts": GEMINI_VOICES,
      "gemini-2.5-pro-preview-tts":   GEMINI_VOICES,
    },
    allVoices: GEMINI_VOICES,
  },
  "xiaomi-mimo": {
    models: [
      { id: "mimo-v2.5-tts", name: "MiMo V2.5 TTS", type: "tts" },
    ],
    voices: {
      "mimo-v2.5-tts": MIMO_VOICES,
    },
  },
  "ollama-local": {
    models: [
      { id: "phonon:latest",           name: "Phonon (Latest)",         type: "tts" },
      { id: "phonon",                  name: "Phonon",                  type: "tts" },
      { id: "phonon:multilingual",     name: "Phonon Multilingual",     type: "tts" },
      { id: "phonon:40m-multilingual", name: "Phonon 40M Multilingual", type: "tts" },
      { id: "phonon:en",               name: "Phonon English",          type: "tts" },
      { id: "phonon:31m-en",           name: "Phonon 31M English",      type: "tts" },
      { id: "phonon:40m-en",           name: "Phonon 40M English",      type: "tts" },
      { id: "phonon:de",               name: "Phonon German",           type: "tts" },
      { id: "phonon:40m-de",           name: "Phonon 40M German",       type: "tts" },
      { id: "phonon:es",               name: "Phonon Spanish",          type: "tts" },
      { id: "phonon:40m-es",           name: "Phonon 40M Spanish",      type: "tts" },
      { id: "phonon:fr",               name: "Phonon French",           type: "tts" },
      { id: "phonon:40m-fr",           name: "Phonon 40M French",       type: "tts" },
      { id: "phonon:pt",               name: "Phonon Portuguese",       type: "tts" },
      { id: "phonon:40m-pt",           name: "Phonon 40M Portuguese",   type: "tts" },
    ],
    voices: {
      "phonon:latest": PHONON_VOICES_FULL,
      phonon: PHONON_VOICES_FULL,
      "phonon:en": PHONON_VOICES_FULL,
      "phonon:31m-en": PHONON_VOICES_FULL,
      "phonon:40m-en": PHONON_VOICES_FULL,
      "phonon:multilingual": PHONON_DEFAULT_VOICE,
      "phonon:40m-multilingual": PHONON_DEFAULT_VOICE,
      "phonon:de": PHONON_DEFAULT_VOICE,
      "phonon:40m-de": PHONON_DEFAULT_VOICE,
      "phonon:es": PHONON_DEFAULT_VOICE,
      "phonon:40m-es": PHONON_DEFAULT_VOICE,
      "phonon:fr": PHONON_DEFAULT_VOICE,
      "phonon:40m-fr": PHONON_DEFAULT_VOICE,
      "phonon:pt": PHONON_DEFAULT_VOICE,
      "phonon:40m-pt": PHONON_DEFAULT_VOICE,
    },
    allVoices: PHONON_VOICES_FULL,
  },
};

// ── Helper: get voices for a specific model ────────────────────────────────
export function getTtsVoicesForModel(provider, modelId) {
  const cfg = TTS_MODELS_CONFIG[provider];
  if (!cfg?.voices) return null;
  return cfg.voices[modelId] || cfg.allVoices || null;
}

// ── Build flat entries for PROVIDER_MODELS backward compat ─────────────────
export function buildTtsProviderModels() {
  const entries = {};
  for (const [provider, cfg] of Object.entries(TTS_MODELS_CONFIG)) {
    if (cfg.models) entries[`${provider}-tts-models`] = cfg.models;
    if (cfg.allVoices) entries[`${provider}-tts-voices`] = cfg.allVoices;
    if (cfg.defaults) entries[provider] = cfg.defaults;
  }
  // Keep openai-tts-voices key pointing to full voice list for backward compat
  entries["openai-tts-voices"] = TTS_MODELS_CONFIG.openai.allVoices;
  entries["openrouter-tts-voices"] = TTS_MODELS_CONFIG.openrouter.allVoices;
  return entries;
}
