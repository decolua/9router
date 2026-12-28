"use client";

import { useState, useEffect } from "react";
import { Card, Modal } from "@/shared/components";
import {
  AI_PROVIDERS,
  getProviderAlias,
  isOpenAICompatibleProvider,
  isAnthropicCompatibleProvider,
} from "@/shared/constants/providers";
import { getModelsByProviderId, getModelKind } from "@/shared/constants/models";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import { TTS_PROVIDER_CONFIG } from "@/shared/constants/ttsProviders";
import { translate } from "@/i18n/runtime";
import { getTtsVoicesForModel } from "open-sse/config/ttsModels.js";
import { GOOGLE_TTS_LANGUAGES } from "open-sse/config/googleTtsLanguages.js";
import { Row } from "./exampleShared";

const DEFAULT_TTS_RESPONSE_EXAMPLE = `// Audio will appear here after running.
// Example JSON response (response_format=json):
{
  "format": "mp3",
  "audio": "//NExAANaAIIAUAAANNNNNNNN..." // base64 encoded MP3
}`;

function pcmToWavBlob(pcmArrayBuffer, sampleRate = 24000, numChannels = 1) {
  const bytesPerSample = 2; // 16-bit
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataSize = pcmArrayBuffer.byteLength;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  function writeString(offset, string) {
    for (let i = 0; i < string.length; i++) {
      view.setUint8(offset + i, string.charCodeAt(i));
    }
  }

  writeString(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeString(8, "WAVE");
  writeString(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true); // 16-bit
  writeString(36, "data");
  view.setUint32(40, dataSize, true);

  new Uint8Array(buffer, 44).set(new Uint8Array(pcmArrayBuffer));
  return new Blob([buffer], { type: "audio/wav" });
}

export function TtsExampleCard({ providerId, customAlias }) {
  const isCompatible =
    isOpenAICompatibleProvider(providerId) || isAnthropicCompatibleProvider(providerId);
  const isManualModelInput = providerId === "selfhosted-tts" || isCompatible;
  const providerAlias = customAlias || getProviderAlias(providerId);
  const config = isCompatible
    ? TTS_PROVIDER_CONFIG["selfhosted-tts"]
    : (TTS_PROVIDER_CONFIG[providerId] || TTS_PROVIDER_CONFIG["edge-tts"]);
  const formatOptions = isCompatible
    ? [
        { value: "mp3", label: "MP3 (Binary)" },
        { value: "pcm", label: "PCM (Raw)" },
        { value: "wav", label: "WAV (Binary)" },
        { value: "json", label: "JSON (Base64)" },
      ]
    : (config.formatOptions || [
        { value: "mp3", label: "MP3 (Binary)" },
        { value: "json", label: "JSON (Base64)" },
      ]);

  // Voice state
  const [selectedVoice, setSelectedVoice]     = useState(config.defaultVoiceId || "");
  const [selectedVoiceName, setSelectedVoiceName] = useState("");
  const [voiceId, setVoiceId]               = useState(config.defaultVoiceId || ""); // editable voice id (elevenlabs/config providers)
  // Voices shown below Voice row after language selected
  const [countryVoices, setCountryVoices]     = useState([]);
  const [selectedLang, setSelectedLang]       = useState("");
  const [selectedModel, setSelectedModel]     = useState(() => {
    const cfgModels = AI_PROVIDERS[providerId]?.ttsConfig?.models;
    if (cfgModels?.length) return cfgModels[0].id;
    if (config.hasModelSelector && config.modelKey) {
      const models = getModelsByProviderId(config.modelKey);
      return models?.[0]?.id || "";
    }
    return "";
  });

  // Live model list (providers with config.modelsEndpoint); null → static list below
  const [liveModels, setLiveModels] = useState(null);
  const [compatModels, setCompatModels] = useState([]);
  const [compatLoading, setCompatLoading] = useState(false);
  const [compatStatus, setCompatStatus] = useState("");

  const loadCompatibleModels = async () => {
    if (!isCompatible) return;
    setCompatLoading(true);
    setCompatStatus("Loading models & voices...");
    try {
      const res = await fetch(
        `/api/media-providers/tts/compatible-models?providerId=${encodeURIComponent(providerId)}`,
        { cache: "no-store" }
      );
      const d = await res.json().catch(() => ({}));
      if (res.ok && Array.isArray(d.models)) {
        setCompatModels(d.models);
        setCompatStatus(d.models.length ? `${d.models.length} TTS models loaded` : "No TTS models found");
      } else {
        setCompatStatus(d.error || `HTTP ${res.status}`);
      }
    } catch {
      setCompatStatus("Failed to load models");
    } finally {
      setCompatLoading(false);
    }
  };

  useEffect(() => {
    if (isCompatible) {
      loadCompatibleModels();
    }
  }, [providerId, isCompatible]);

  const activeCompatModel = isCompatible
    ? compatModels.find((m) => m.id === selectedModel.trim()) || null
    : null;
  const compatVoices = activeCompatModel?.supportedVoices || [];
  const isFishAudio = providerId === "fish-audio" || /fish-audio/i.test(selectedModel);

  // Fish Audio public voice catalog (works for direct fish-audio + any compatible/openrouter fish-audio model)
  const [fishLang, setFishLang] = useState("id");
  const [fishSearch, setFishSearch] = useState("");
  const [fishVoices, setFishVoices] = useState([]);
  const [fishLoading, setFishLoading] = useState(false);
  const [fishStatus, setFishStatus] = useState("");
  const [fishLoadedKey, setFishLoadedKey] = useState("");

  const loadFishAudioVoices = async (langOverride, searchOverride) => {
    const lang = langOverride ?? fishLang;
    const search = (searchOverride ?? fishSearch).trim();
    setFishLoading(true);
    setFishStatus("Loading Fish Audio voices...");
    try {
      const qs = new URLSearchParams({
        language: lang,
        sort_by: "score",
        pageSize: "10",
      });
      if (search) qs.set("search", search);
      const res = await fetch(`/api/media-providers/tts/fish-audio/voices?${qs.toString()}`, {
        cache: "no-store",
      });
      const d = await res.json().catch(() => ({}));
      if (res.ok && Array.isArray(d.voices)) {
        setFishVoices(d.voices);
        setFishLoadedKey(`${lang}:${search}`);
        setFishStatus(d.voices.length ? `${d.voices.length} Fish Audio voices` : "No voices found");
      } else {
        setFishStatus(d.error || `HTTP ${res.status}`);
      }
    } catch {
      setFishStatus("Failed to load Fish Audio voices");
    } finally {
      setFishLoading(false);
    }
  };

  useEffect(() => {
    if (isFishAudio && !fishLoadedKey && !fishLoading) {
      loadFishAudioVoices("id", "");
    }
  }, [isFishAudio]);

  useEffect(() => {
    if (!config.modelsEndpoint) return;
    let cancelled = false;
    fetch(config.modelsEndpoint)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (!cancelled && d?.source === "live" && d.models?.length) setLiveModels(d.models); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [providerId, config.modelsEndpoint]);

  // Form state
  const [input, setInput]               = useState("Hello, this is a text to speech test.");
  const [style, setStyle]               = useState(""); // style/voice instructions (e.g. MiMo voicedesign)
  const [apiKey, setApiKey]             = useState("");
  const [useTunnel, setUseTunnel]       = useState(false);
  const [localEndpoint, setLocalEndpoint]   = useState("");
  const [tunnelEndpoint, setTunnelEndpoint] = useState("");
  const [responseFormat, setResponseFormat] = useState(() => config.defaultFormat || config.formatOptions?.[0]?.value || "mp3");
  const [audioUrl, setAudioUrl]         = useState("");
  const [downloadUrl, setDownloadUrl]   = useState("");
  const [jsonResponse, setJsonResponse] = useState(null); // Store JSON response
  const [running, setRunning]           = useState(false);
  const [error, setError]               = useState("");
  const [latency, setLatency]           = useState(null);
  const { copied: copiedCurl, copy: copyCurl } = useCopyToClipboard();

  // Country picker modal state
  const [modalOpen, setModalOpen]           = useState(false);
  const [languages, setLanguages]           = useState([]);
  const [modalLoading, setModalLoading]     = useState(false);
  const [modalSearch, setModalSearch]       = useState("");
  const [modalError, setModalError]         = useState("");
  const [byLang, setByLang]                 = useState({});
  // Language hint (e.g. Gemini/MiMo): guides the spoken language without affecting voice selection
  const [languageHint, setLanguageHint]     = useState("");
  // Number of stored provider connections (shown when no dashboard API key)
  const [connectionCount, setConnectionCount] = useState(0);

  useEffect(() => {
    setLocalEndpoint(window.location.origin);
    fetch("/api/keys")
      .then((r) => r.json())
      .then((d) => { setApiKey((d.keys || []).find((k) => k.isActive !== false)?.key || ""); })
      .catch(() => {});
    fetch("/api/providers", { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => { setConnectionCount((d.connections || []).filter((c) => c.provider === providerId && c.isActive !== false).length); })
      .catch(() => {});
    fetch("/api/tunnel/status")
      .then((r) => r.json())
      .then((d) => { if (d.publicUrl) setTunnelEndpoint(d.publicUrl); })
      .catch(() => {});

    // Re-initialize model and voice state when providerId changes
    const initialModel = (() => {
      const cfgModels = AI_PROVIDERS[providerId]?.ttsConfig?.models;
      if (cfgModels?.length) return cfgModels[0].id;
      if (config.hasModelSelector && config.modelKey) {
        const models = getModelsByProviderId(config.modelKey);
        return models?.[0]?.id || "";
      }
      return "";
    })();
    setSelectedModel(initialModel);
    setVoiceId(config.defaultVoiceId || "");
    setSelectedVoice(config.defaultVoiceId || "");
    setSelectedVoiceName("");
    setCountryVoices([]);
    setSelectedLang("");
    setResponseFormat(config.defaultFormat || config.formatOptions?.[0]?.value || "mp3");
    setAudioUrl("");
    setDownloadUrl("");

    // Pre-select default voice based on provider config
    if (config.voiceSource === "hardcoded") {
      const defaultModel = initialModel;
      // Use per-model voices if available, else flat list
      const voices = (config.voicesPerModel && defaultModel)
        ? (getTtsVoicesForModel(providerId, defaultModel) || [])
        : getModelsByProviderId(config.voiceKey || providerId).filter((m) => getModelKind(m) === "tts");
      if (voices.length) {
        if (config.hasBrowseButton) {
          // Google TTS: pre-select "en" (English) as default, show as single voice chip
          const defaultVoice = voices.find((v) => v.id === "en") || voices[0];
          setSelectedLang(defaultVoice.id);
          setSelectedVoice(defaultVoice.id);
          setSelectedVoiceName(defaultVoice.name);
          setCountryVoices([{ id: defaultVoice.id, name: defaultVoice.name }]);
        } else {
          // OpenAI/OpenRouter: set voice chips directly (no language picker)
          setCountryVoices(voices);
          setSelectedVoice(voices[0].id);
          setSelectedVoiceName(voices[0].name || voices[0].id);
          if (config.hasVoiceIdInput) setVoiceId(voices[0].id);
        }
      }
    }
    // api-language (edge-tts, local-device, elevenlabs): NO default load, wait for user to pick language
    // config (nvidia, hyperbolic, deepgram, huggingface, cartesia, playht, coqui, tortoise, inworld, qwen):
    // use ttsConfig.models for model selector; voice is empty by default (backend uses provider default)
  }, [providerId]);

  // Update voices when model changes (voicesPerModel providers)
  useEffect(() => {
    if (!config.voicesPerModel || !selectedModel) return;
    const voices = getTtsVoicesForModel(providerId, selectedModel) || [];
    setCountryVoices(voices);
    if (voices.length) {
      setSelectedVoice(voices[0].id);
      setSelectedVoiceName(voices[0].name || voices[0].id);
    } else {
      // Model has no preset voices (voicedesign/voiceclone) — drop stale voice
      setSelectedVoice("");
      setSelectedVoiceName("");
    }
  }, [selectedModel]);

  // Open modal — load language list
  const openModal = async () => {
    setModalOpen(true);
    setModalSearch("");
    setModalError("");
    if (languages.length) return; // already loaded
    setModalLoading(true);
    try {
      if (config.voiceSource === "hardcoded") {
        // Build languages/byLang from static providerModels data
        const voiceKey = config.voiceKey || providerId;
        const voices = getModelsByProviderId(voiceKey).filter((m) => getModelKind(m) === "tts");
        const byLangMap = {};
        for (const v of voices) {
          if (!byLangMap[v.id]) byLangMap[v.id] = { code: v.id, name: v.name, voices: [{ id: v.id, name: v.name }] };
        }
        setByLang(byLangMap);
        setLanguages(Object.values(byLangMap).sort((a, b) => a.name.localeCompare(b.name)));
      } else {
        // Use provider-specific apiEndpoint if available, else default to edge-tts voices API
        const url = config.apiEndpoint
          ? config.apiEndpoint
          : `/api/media-providers/tts/voices?provider=${providerId === "local-device" ? "local-device" : "edge-tts"}`;
        const r = await fetch(url);
        const d = await r.json();
        if (d.error) { setModalError(d.error); return; }
        setLanguages(d.languages || []);
        setByLang(d.byLang || {});
      }
    } catch (e) {
      setModalError(e.message);
    } finally {
      setModalLoading(false);
    }
  };

  // Click language → close modal → show voices below
  const handlePickLanguage = (lang) => {
    setModalOpen(false);
    setSelectedLang(lang.code);
    const voices = byLang[lang.code]?.voices || [];
    setCountryVoices(voices);
    // Auto-select first voice
    if (voices.length) {
      setSelectedVoice(voices[0].id);
      setSelectedVoiceName(voices[0].name);
      if (config.hasVoiceIdInput) setVoiceId(voices[0].id);
    }
  };

  const filteredLanguages = modalSearch
    ? languages.filter((c) =>
        c.name.toLowerCase().includes(modalSearch.toLowerCase()) ||
        c.code.toLowerCase().includes(modalSearch.toLowerCase())
      )
    : languages;

  const endpoint = useTunnel ? tunnelEndpoint : localEndpoint;
  // For ElevenLabs/config-driven: prefer manual voiceId (if any), else fall back to selectedVoice
  const activeVoiceId = config.hasVoiceIdInput ? (voiceId || selectedVoice) : selectedVoice;
  const modelFull = (() => {
    if (isCompatible) {
      const model = selectedModel.trim();
      return model ? `${providerAlias}/${model}` : "";
    }
    if (providerId === "selfhosted-tts") {
      const model = selectedModel.trim();
      const voice = activeVoiceId.trim();
      return model ? `${providerAlias}/${model}${voice ? `/${voice}` : ""}` : "";
    }
    if (providerId === "ollama-local") {
      const model = (selectedModel || "phonon:multilingual").trim();
      const voice = activeVoiceId.trim();
      return `${providerAlias}/${model}${voice && voice !== "default" ? `/${voice}` : ""}`;
    }
    if (config.hasModelSelector && selectedModel && activeVoiceId) return `${providerAlias}/${selectedModel}/${activeVoiceId}`;
    if (config.hasModelSelector && selectedModel) return `${providerAlias}/${selectedModel}`;
    if (activeVoiceId) return `${providerAlias}/${activeVoiceId}`;
    return "";
  })();

  const ttsBody = (() => {
    const b = { model: modelFull, input };
    if (isCompatible && activeVoiceId.trim()) b.voice = activeVoiceId.trim();
    if (config.hasLanguageHint && languageHint) b.language = languageHint;
    if (config.hasStyleInput && style.trim()) b.style = style.trim();
    if (responseFormat && responseFormat !== "json" && responseFormat !== "mp3") {
      b.response_format = responseFormat;
    }
    return b;
  })();

  const outputExt = responseFormat === "pcm" ? "pcm" : (responseFormat === "wav" || providerId === "ollama-local") ? "wav" : "mp3";
  const curlSnippet = `curl -X POST ${endpoint}/v1/audio/speech${responseFormat === "json" ? "?response_format=json" : ""} \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer ${apiKey || "YOUR_KEY"}" \\
  -d '${JSON.stringify(ttsBody)}' \\
  ${responseFormat === "json" ? "" : `--output speech.${outputExt}`}`;

  const handleRun = async () => {
    if (!input.trim() || !modelFull) return;
    setRunning(true);
    setError("");
    setAudioUrl("");
    setDownloadUrl("");
    setJsonResponse(null);
    const start = Date.now();
    try {
      const headers = { "Content-Type": "application/json" };
      if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;
      const url = `/api/v1/audio/speech${responseFormat === "json" ? "?response_format=json" : ""}`;
      const res = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ ...ttsBody, input: input.trim() }),
      });
      setLatency(Date.now() - start);
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        setError(d?.error?.message || d?.error || `HTTP ${res.status}`);
        return;
      }
      
      if (responseFormat === "json") {
        const data = await res.json();
        setJsonResponse(data); // Store full JSON response
        const format = data.format || "mp3";
        const audioBlob = await fetch(`data:audio/${format};base64,${data.audio}`).then(r => r.blob());
        const objUrl = URL.createObjectURL(audioBlob);
        setAudioUrl(objUrl);
        setDownloadUrl(objUrl);
      } else if (responseFormat === "pcm") {
        const pcmBuffer = await res.arrayBuffer();
        const pcmBlob = new Blob([pcmBuffer], { type: "audio/pcm" });
        setDownloadUrl(URL.createObjectURL(pcmBlob));
        // Wrap raw PCM buffer with WAV header so browser <audio> tag can play it
        const wavBlob = pcmToWavBlob(pcmBuffer, 24000, 1);
        setAudioUrl(URL.createObjectURL(wavBlob));
      } else {
        const blob = await res.blob();
        const objUrl = URL.createObjectURL(blob);
        setAudioUrl(objUrl);
        setDownloadUrl(objUrl);
      }
    } catch (e) {
      setError(e.message || "Network error");
    } finally {
      setRunning(false);
    }
  };

  return (
    <>
      <Card>
        <h2 className="text-lg font-semibold mb-4">Example</h2>

        <div className="flex flex-col gap-2.5">
          {/* Endpoint + API Key as read-only text */}
          <Row label="Endpoint">
            <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:items-center">
              <span className="w-full min-w-0 flex-1 px-3 py-1.5 text-sm font-mono text-text-main bg-sidebar rounded-lg truncate">
                {endpoint}/v1/audio/speech
              </span>
              {tunnelEndpoint && (
                <button
                  onClick={() => setUseTunnel((v) => !v)}
                  title={useTunnel ? "Using tunnel" : "Using local"}
                  className={`flex items-center gap-1 text-xs px-2 py-1.5 rounded-lg border shrink-0 transition-colors ${
                    useTunnel ? "border-primary/40 bg-primary/10 text-primary" : "border-border text-text-muted hover:text-primary"
                  }`}
                >
                  <span className="material-symbols-outlined text-[14px]">wifi_tethering</span>
                  Tunnel
                </button>
              )}
            </div>
          </Row>
          <Row label="API Key">
            <span className="px-3 py-1.5 text-sm font-mono text-text-main bg-sidebar rounded-lg truncate block">
              {apiKey
                ? `${apiKey.slice(0, 8)}${"•".repeat(Math.min(20, Math.max(0, apiKey.length - 8)))}`
                : connectionCount > 0
                  ? <span className="text-text-muted italic">Using stored key(s) · {connectionCount} connection{connectionCount > 1 ? "s" : ""}</span>
                  : <span className="text-text-muted italic">No key configured</span>}
            </span>
          </Row>

          {/* Model selector — prefer PROVIDER_MODELS[kind=tts], else providerModels via modelKey */}
          {isManualModelInput && (
            <Row label="Model">
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center gap-2">
                  <input
                    list={isCompatible ? "compat-tts-models" : undefined}
                    value={selectedModel}
                    onChange={(e) => setSelectedModel(e.target.value)}
                    placeholder={isCompatible ? "e.g. fish-audio/s2.1-pro-free:free, heygen/heygen-voice-1-turbo:free" : "e.g. kokoro or Qwen3-TTS-12Hz-1.7B-CustomVoice-bf16"}
                    className="w-full min-w-0 flex-1 px-3 py-1.5 text-sm border border-border rounded-lg bg-background focus:outline-none focus:border-primary font-mono"
                  />
                  {isCompatible && (
                    <button
                      type="button"
                      onClick={loadCompatibleModels}
                      disabled={compatLoading}
                      className="px-2.5 py-1.5 text-xs rounded-lg border border-border bg-sidebar hover:border-primary text-text-main shrink-0 transition-colors disabled:opacity-50"
                    >
                      {compatLoading ? "Loading..." : "Load Models"}
                    </button>
                  )}
                </div>
                {isCompatible && (
                  <>
                    <datalist id="compat-tts-models">
                      {compatModels.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.name}{m.supportedVoices?.length ? ` (${m.supportedVoices.length} voices)` : ""}
                        </option>
                      ))}
                    </datalist>
                    {compatStatus && (
                      <span className="text-[11px] text-text-muted">{compatStatus}</span>
                    )}
                  </>
                )}
              </div>
            </Row>
          )}
          {!isManualModelInput && config.hasModelSelector && (config.modelKey || getModelsByProviderId(providerId).some(m => getModelKind(m) === "tts")) && (
            <Row label="Model">
              <select
                value={selectedModel}
                onChange={(e) => setSelectedModel(e.target.value)}
                className="w-full px-3 py-1.5 text-sm border border-border rounded-lg bg-background focus:outline-none focus:border-primary"
              >
                {(() => {
                  const ttsModels = getModelsByProviderId(providerId).filter(m => getModelKind(m) === "tts");
                  const list = (config.modelsEndpoint && liveModels) || (ttsModels.length ? ttsModels : getModelsByProviderId(config.modelKey) || []);
                  return list.map((m) => (
                    <option key={m.id} value={m.id}>{m.name || m.id}</option>
                  ));
                })()}
              </select>
            </Row>
          )}

          {/* Language hint dropdown (Gemini, Xiaomi MiMo) — sends body.language to guide pronunciation */}
          {config.hasLanguageHint && (
            <Row label="Language">
              <select
                value={languageHint}
                onChange={(e) => setLanguageHint(e.target.value)}
                className="w-full px-3 py-1.5 text-sm border border-border rounded-lg bg-background focus:outline-none focus:border-primary"
              >
                <option value="">Auto-detect</option>
                {(config.languageOptions || GOOGLE_TTS_LANGUAGES).map((l) =>
                  typeof l === "string"
                    ? <option key={l} value={l}>{l}</option>
                    : <option key={l.id} value={l.name}>{l.name}</option>
                )}
              </select>
            </Row>
          )}

          {/* Language row + Browse button (edge-tts, local-device, elevenlabs) */}
          {config.hasBrowseButton && (
            <Row label="Language">
              <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:items-center">
                <button
                  onClick={openModal}
                  className="w-full min-w-0 flex-1 px-3 py-1.5 text-sm border border-border rounded-lg bg-background font-mono truncate text-left hover:border-primary/40 transition-colors"
                >
                  {selectedLang
                    ? <span className="text-text-main">{languages.find((l) => l.code === selectedLang)?.name || selectedLang}</span>
                    : <span className="text-text-muted">No language selected</span>}
                </button>
                <button
                  onClick={openModal}
                  className="flex w-full items-center justify-center gap-1 text-xs px-2.5 py-1.5 rounded-lg border border-border text-text-muted hover:text-primary hover:border-primary/40 transition-colors sm:w-auto sm:shrink-0"
                >
                  <span className="material-symbols-outlined text-[14px]">language</span>
                  Select language
                </button>
              </div>
            </Row>
          )}

          {/* Voice chips — shown after language picked (edge-tts, local-device) or always (OpenAI/ElevenLabs/MiMo) */}
          {countryVoices.length > 0 && (
            <Row label="Voice">
              <div className="flex flex-wrap gap-1.5">
                {countryVoices.map((v) => (
                  <button
                    key={v.id}
                    onClick={() => {
                      setSelectedVoice(v.id);
                      setSelectedVoiceName(v.name);
                      if (config.hasVoiceIdInput) setVoiceId(v.id);
                    }}
                    className={`px-2.5 py-1 rounded-full text-xs border transition-colors ${
                      selectedVoice === v.id
                        ? "bg-primary/15 border-primary/40 text-primary font-medium"
                        : "border-border text-text-muted hover:text-primary hover:border-primary/40"
                    }`}
                  >
                    {v.name}
                    {v.language ? ` · ${v.language}` : ""}
                    {v.gender ? ` · ${v.gender[0].toUpperCase()}` : ""}
                    {v.free_users_allowed === true && (
                      <span className="ml-1.5 px-1 py-0.5 text-[9px] font-semibold rounded bg-green-500/15 text-green-700 border border-green-500/20">Free</span>
                    )}
                    {v.free_users_allowed === false && (
                      <span className="ml-1.5 px-1 py-0.5 text-[9px] font-semibold rounded bg-amber-500/15 text-amber-700 border border-amber-500/20">Paid</span>
                    )}
                  </button>
                ))}
              </div>
            </Row>
          )}

          {/* Voice ID input (ElevenLabs) — manual entry or auto-fill from chip */}
          {config.hasVoiceIdInput && (
            <Row label="Voice ID">
              <div className="flex flex-col gap-1">
                <div className="relative">
                  <input
                    list={isCompatible && compatVoices.length ? "compat-tts-voices" : undefined}
                    value={voiceId}
                    onChange={(e) => {
                      setVoiceId(e.target.value);
                      setSelectedVoice(e.target.value);
                    }}
                    placeholder={
                      isCompatible
                        ? (compatVoices.length ? `pick from ${compatVoices.length} voices or enter ID` : "optional (leave blank or enter reference ID)")
                        : isManualModelInput || providerId === "ollama-local"
                          ? "e.g. alloy, nova, echo, or default"
                          : "e.g. CwhRBWXzGAHq8TQ4Fs17"
                    }
                    className="w-full px-3 py-1.5 pr-7 text-sm border border-border rounded-lg bg-background focus:outline-none focus:border-primary font-mono"
                  />
                  {voiceId && (
                    <button
                      type="button"
                      onClick={() => { setVoiceId(""); setSelectedVoice(""); }}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-text-muted hover:text-primary transition-colors"
                    >
                      <span className="material-symbols-outlined text-[14px]">close</span>
                    </button>
                  )}
                </div>
                {isCompatible && compatVoices.length > 0 && (
                  <>
                    <datalist id="compat-tts-voices">
                      {compatVoices.map((v) => (
                        <option key={v} value={v} />
                      ))}
                    </datalist>
                    <div className="flex flex-wrap gap-1 max-h-24 overflow-y-auto pt-0.5">
                      {compatVoices.slice(0, 30).map((v) => (
                        <button
                          key={v}
                          type="button"
                          onClick={() => { setVoiceId(v); setSelectedVoice(v); }}
                          className={`px-2 py-0.5 text-[11px] font-mono rounded-full border transition-colors ${
                            voiceId === v
                              ? "border-primary bg-primary/10 text-primary"
                              : "border-border text-text-muted hover:border-primary hover:text-text-main"
                          }`}
                        >
                          {v}
                        </button>
                      ))}
                      {compatVoices.length > 30 && (
                        <span className="text-[11px] text-text-muted px-1 py-0.5">
                          +{compatVoices.length - 30} more in dropdown
                        </span>
                      )}
                    </div>
                  </>
                )}
                {isFishAudio && (
                  <div className="mt-1.5 flex flex-col gap-2 rounded-lg border border-border bg-sidebar/50 p-2.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <select
                        value={fishLang}
                        onChange={(e) => {
                          const next = e.target.value;
                          setFishLang(next);
                          loadFishAudioVoices(next, fishSearch);
                        }}
                        className="px-2 py-1 text-xs border border-border rounded-md bg-background focus:outline-none focus:border-primary"
                      >
                        <option value="id">Indonesia (id)</option>
                        <option value="en">English (en)</option>
                        <option value="ja">Japanese (ja)</option>
                        <option value="zh">Chinese (zh)</option>
                        <option value="ko">Korean (ko)</option>
                        <option value="all">All Languages</option>
                      </select>
                      <input
                        value={fishSearch}
                        onChange={(e) => setFishSearch(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            loadFishAudioVoices(fishLang, fishSearch);
                          }
                        }}
                        placeholder="Search Fish Audio voice..."
                        className="min-w-[140px] flex-1 px-2 py-1 text-xs border border-border rounded-md bg-background focus:outline-none focus:border-primary"
                      />
                      <button
                        type="button"
                        onClick={() => loadFishAudioVoices(fishLang, fishSearch)}
                        disabled={fishLoading}
                        className="px-2.5 py-1 text-xs rounded-md border border-border bg-background hover:border-primary text-text-main shrink-0 disabled:opacity-50"
                      >
                        {fishLoading ? "Loading..." : "Load Voices"}
                      </button>
                    </div>
                    {fishStatus && (
                      <span className="text-[11px] text-text-muted">{fishStatus}</span>
                    )}
                    {fishVoices.length > 0 && (
                      <div className="flex flex-col gap-1 max-h-44 overflow-y-auto">
                        {fishVoices.map((v) => (
                          <div
                            key={v.id}
                            className={`flex items-center gap-2 rounded-md border px-2 py-1 text-xs transition-colors ${
                              voiceId === v.id
                                ? "border-primary bg-primary/10"
                                : "border-border bg-background hover:border-primary/60"
                            }`}
                          >
                            <button
                              type="button"
                              onClick={() => { setVoiceId(v.id); setSelectedVoice(v.id); }}
                              className="min-w-0 flex-1 text-left"
                            >
                              <div className="font-medium truncate text-text-main">{v.name}</div>
                              <div className="font-mono text-[10px] text-text-muted truncate">
                                {v.id}{v.tags?.length ? ` · ${v.tags.slice(0, 3).join(", ")}` : ""}
                              </div>
                            </button>
                            {v.sampleUrl && (
                              <audio
                                controls
                                preload="none"
                                src={v.sampleUrl}
                                className="h-7 w-28 shrink-0"
                              />
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </Row>
          )}

          {/* Google TTS: Language dropdown */}
          {config.hasLanguageDropdown && (
            <Row label="Language">
              <select
                value={selectedVoice}
                onChange={(e) => {
                  const m = getModelsByProviderId(providerId).filter((m) => getModelKind(m) === "tts").find((m) => m.id === e.target.value);
                  setSelectedVoice(e.target.value);
                  setSelectedVoiceName(m?.name || e.target.value);
                }}
                className="w-full px-3 py-1.5 text-sm border border-border rounded-lg bg-background focus:outline-none focus:border-primary"
              >
                {getModelsByProviderId(providerId).filter((m) => getModelKind(m) === "tts").map((m) => (
                  <option key={m.id} value={m.id}>{m.name || m.id}</option>
                ))}
              </select>
            </Row>
          )}

          {/* Input */}
          <Row label="Input">
            <div className="relative">
              <input
                value={input}
                onChange={(e) => setInput(e.target.value)}
                className="w-full px-3 py-1.5 pr-7 text-sm border border-border rounded-lg bg-background focus:outline-none focus:border-primary"
              />
              {input && (
                <button
                  type="button"
                  onClick={() => setInput("")}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-text-muted hover:text-primary transition-colors"
                >
                  <span className="material-symbols-outlined text-[14px]">close</span>
                </button>
              )}
            </div>
          </Row>

          {/* Style / voice instructions (Xiaomi MiMo) */}
          {config.hasStyleInput && (
            <Row label={translate("Style")}>
              <div className="relative">
                <textarea
                  value={style}
                  onChange={(e) => setStyle(e.target.value)}
                  placeholder={translate("e.g. a warm, gentle voice, speaking slowly with a British accent")}
                  rows={2}
                  className="w-full px-3 py-1.5 pr-7 text-sm border border-border rounded-lg bg-background focus:outline-none focus:border-primary resize-none"
                />
                {style && (
                  <button
                    type="button"
                    onClick={() => setStyle("")}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-text-muted hover:text-primary transition-colors"
                  >
                    <span className="material-symbols-outlined text-[14px]">close</span>
                  </button>
                )}
              </div>
            </Row>
          )}

          {/* Output Format */}
          <Row label="Output Format">
            <select
              value={responseFormat}
              onChange={(e) => setResponseFormat(e.target.value)}
              className="w-full px-3 py-1.5 text-sm border border-border rounded-lg bg-background focus:outline-none focus:border-primary"
            >
              {formatOptions.map((opt) => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>
          </Row>

          {/* Curl + Run */}
          <div className="mt-1">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between mb-1.5">
              <span className="text-xs font-semibold text-text-muted uppercase tracking-wider">Request</span>
              <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:items-center">
                <button
                  onClick={() => copyCurl(curlSnippet)}
                  className="inline-flex items-center gap-1 text-xs text-text-muted hover:text-primary transition-colors"
                >
                  <span className="material-symbols-outlined text-[14px]">{copiedCurl ? "check" : "content_copy"}</span>
                  {copiedCurl ? "Copied" : "Copy"}
                </button>
                <button
                  onClick={handleRun}
                  disabled={running || !input.trim() || !modelFull}
                  className="flex w-full sm:w-auto items-center justify-center gap-1.5 px-3 py-1 rounded-lg bg-[#e56a4a] text-white text-xs font-medium hover:bg-[#c24a2f] transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <span className="material-symbols-outlined text-[14px]" style={running ? { animation: "spin 1s linear infinite" } : undefined}>
                    play_arrow
                  </span>
                  {running ? "Generating..." : "Run"}
                </button>
              </div>
            </div>
            <pre className="bg-sidebar rounded-lg px-3 py-2.5 text-xs font-mono text-text-main overflow-x-auto whitespace-pre-wrap break-all">{curlSnippet}</pre>
          </div>

          {error && <p className="text-xs text-red-500 break-words">{error}</p>}

          {/* Audio player */}
          {audioUrl ? (
            <div>
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between mb-1.5">
                <span className="text-xs font-semibold text-text-muted uppercase tracking-wider">
                  Response {latency && <span className="font-normal normal-case">&#9889; {latency}ms</span>}
                </span>
                <a
                  href={downloadUrl || audioUrl}
                  download={`speech.${responseFormat === "pcm" ? "pcm" : (responseFormat === "wav" || providerId === "ollama-local") ? "wav" : "mp3"}`}
                  className="inline-flex items-center gap-1 text-xs text-text-muted hover:text-primary transition-colors"
                >
                  <span className="material-symbols-outlined text-[14px]">download</span>
                  Download
                </a>
              </div>
              <audio controls src={audioUrl} className="w-full" />
              
              {/* JSON Response (if format is json) */}
              {jsonResponse && (
                <div className="mt-3">
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between mb-1.5">
                    <span className="text-xs font-semibold text-text-muted uppercase tracking-wider">JSON Response</span>
                  </div>
                  <pre className="bg-sidebar rounded-lg px-3 py-2.5 text-xs font-mono text-text-main overflow-x-auto whitespace-pre-wrap break-all">
                    {JSON.stringify({
                      format: jsonResponse.format,
                      audio: jsonResponse.audio ? `${jsonResponse.audio.substring(0, 100)}...` : ""
                    }, null, 2)}
                  </pre>
                </div>
              )}
            </div>
          ) : (
            <div>
            <span className="text-xs font-semibold text-text-muted uppercase tracking-wider">Response</span>
            <pre className="mt-1.5 bg-sidebar rounded-lg px-3 py-2.5 text-xs font-mono text-text-main overflow-x-auto whitespace-pre-wrap break-all opacity-50">{DEFAULT_TTS_RESPONSE_EXAMPLE}</pre>
          </div>
          )}
        </div>
      </Card>

      <Modal
        isOpen={modalOpen}
        onClose={() => setModalOpen(false)}
        title="Select Language"
        size="md"
      >
        <div className="flex flex-col gap-3">
          <input
            autoFocus
            value={modalSearch}
            onChange={(e) => setModalSearch(e.target.value)}
            placeholder="Search language..."
            aria-label="Search language"
            className="w-full px-3 py-2 text-sm border border-border rounded-[12px] lg-inset focus:outline-none focus:border-primary"
          />
          <div className="max-h-[50vh] overflow-y-auto">
            {modalError && <p role="alert" className="text-xs text-red-700 dark:text-red-400 px-2 py-1">{modalError}</p>}
            {modalLoading ? (
              <p className="text-xs text-text-muted px-2 py-3">Loading...</p>
            ) : (
              <div className="flex flex-col gap-0.5">
                {filteredLanguages.map((c) => (
                  <button
                    key={c.code}
                    type="button"
                    aria-pressed={selectedLang === c.code}
                    onClick={() => handlePickLanguage(c)}
                    className={`flex items-center justify-between w-full px-3 py-2 rounded-[10px] text-left hover:bg-surface-2 transition-colors ${
                      selectedLang === c.code ? "bg-primary/10 text-primary" : ""
                    }`}
                  >
                    <span className="text-sm">{c.name}</span>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-xs text-text-muted">{c.voices.length} voices</span>
                      {selectedLang === c.code && (
                        <span aria-hidden="true" className="material-symbols-outlined text-[16px] text-primary">check</span>
                      )}
                    </div>
                  </button>
                ))}
                {filteredLanguages.length === 0 && (
                  <p className="text-xs text-text-muted px-2 py-3">No languages found.</p>
                )}
              </div>
            )}
          </div>
        </div>
      </Modal>
    </>
  );
}
