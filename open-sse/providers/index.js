// Single source: build PROVIDERS + PROVIDER_MODELS from registry/{id}.js (transport + models co-located).
import REGISTRY from "./registry/index.js";
import { PROVIDER_DEFAULTS } from "./schema.js";
import { normalizeModel } from "./models/schema.js";
import { buildTtsProviderModels } from "../config/ttsModels.js";

// oauth block is canonical for these fields; inject into transport so executors reading
// this.config.{clientId,clientSecret,tokenUrl} keep working without duplicating in transport
const OAUTH_INJECT_FIELDS = ["clientId", "clientSecret", "tokenUrl"];

// transport: re-apply shared default (format:"openai") + inject oauth-canonical fields
// Bridge providers own their session and may listen on a custom loopback port,
// so a deployment can move one without forking the registry. The env var names
// the bridge root (http://host:port) or the full endpoint; the /v1 path suffix
// is added here so a plain address is enough.
const TRANSPORT_BASEURL_ENV = {
  "metaai-wa": "META_AI_BRIDGE_URL",
};

function buildTransport(transport, oauth, providerId) {
  const t = { ...transport };
  const envKey = TRANSPORT_BASEURL_ENV[providerId];
  const envValue = envKey ? String(process.env[envKey] || "").trim() : "";
  if (envValue) {
    const root = envValue.replace(/\/+$/, "");
    t.baseUrl = /\/chat\/completions$/.test(root)
      ? root
      : `${root.replace(/\/v1$/, "")}/v1/chat/completions`;
  }
  if (!t.format) t.format = PROVIDER_DEFAULTS.format;
  if (oauth) {
    for (const f of OAUTH_INJECT_FIELDS) {
      if (t[f] === undefined && oauth[f] !== undefined) t[f] = oauth[f];
    }
  }
  return t;
}

const MEDIA_KEYS = new Set([
  "serviceKinds", "ttsConfig", "sttConfig", "embeddingConfig",
  "imageConfig", "imageToTextConfig", "videoConfig", "musicConfig",
  "searchViaChat", "searchConfig", "fetchConfig", "systemoneConfig",
  "modelsFetcher", "mediaPriority", "hiddenKinds",
]);

export const PROVIDERS = {};
export const PROVIDER_MODELS = {};
export const PROVIDER_OAUTH = {};
export const PROVIDER_MEDIA = {};
for (const entry of REGISTRY) {
  if (entry.transport) {
    PROVIDERS[entry.id] = buildTransport(entry.transport, entry.oauth, entry.id);
    if (entry.transports) PROVIDERS[entry.id].transports = entry.transports;
  }
  if (entry.models !== undefined) {
    const normalized = entry.models.map(normalizeModel);
    PROVIDER_MODELS[entry.alias || entry.id] = normalized;
    if (entry.id) PROVIDER_MODELS[entry.id] = normalized;
    if (Array.isArray(entry.aliases)) {
      for (const a of entry.aliases) PROVIDER_MODELS[a] = normalized;
    }
  }
  if (entry.oauth) PROVIDER_OAUTH[entry.id] = entry.oauth;
  // Build PROVIDER_MEDIA from top-level fields (post-migration) + legacy entry.media
  const mediaFields = {};
  for (const k of MEDIA_KEYS) {
    if (entry[k] !== undefined) mediaFields[k] = entry[k];
  }
  if (entry.media) Object.assign(mediaFields, entry.media);
  if (Object.keys(mediaFields).length) PROVIDER_MEDIA[entry.id] = mediaFields;
}

// TTS model/voice tables keyed by special names (openai-tts-models, ...), not provider ids
Object.assign(PROVIDER_MODELS, buildTtsProviderModels());
