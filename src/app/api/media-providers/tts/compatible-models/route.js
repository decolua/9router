import { NextResponse } from "next/server";
import { getProviderConnections, getProviderNodeById } from "@/models";
import {
  isOpenAICompatibleProvider,
  isAnthropicCompatibleProvider,
} from "@/shared/constants/providers";

export const dynamic = "force-dynamic";

function sanitizeBaseUrl(raw) {
  let base = String(raw || "").trim().replace(/\/+$/, "");
  if (base.endsWith("/audio/speech")) {
    base = base.slice(0, -"/audio/speech".length);
  } else if (base.endsWith("/messages")) {
    base = base.slice(0, -"/messages".length);
  }
  return base;
}

function hasHeader(headers, name) {
  const target = name.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === target);
}

function isTtsModel(entry) {
  if (!entry || typeof entry !== "object") return false;
  if (Array.isArray(entry.endpoints) && entry.endpoints.some((e) => /\/audio\/speech|\/tts/i.test(String(e)))) {
    return true;
  }
  if (Array.isArray(entry.supported_voices) && entry.supported_voices.length > 0) {
    return true;
  }
  if (entry.capabilities?.speech_generation === true) {
    return true;
  }
  const outputs = entry.architecture?.output_modalities;
  if (Array.isArray(outputs) && outputs.some((m) => String(m).toLowerCase() === "speech")) {
    return true;
  }
  return false;
}

// GET /api/media-providers/tts/compatible-models?providerId=...
export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const providerId = String(searchParams.get("providerId") || "").trim();

  if (!providerId || (!isOpenAICompatibleProvider(providerId) && !isAnthropicCompatibleProvider(providerId))) {
    return NextResponse.json({ error: "Invalid compatible providerId" }, { status: 400 });
  }

  try {
    const node = await getProviderNodeById(providerId);
    if (!node) {
      return NextResponse.json({ error: "Provider node not found" }, { status: 404 });
    }

    const base = sanitizeBaseUrl(node.baseUrl);
    if (!base) {
      return NextResponse.json({ error: "Provider baseUrl is missing" }, { status: 400 });
    }

    const conns = await getProviderConnections({ provider: providerId });
    const activeConn = conns.find((c) => c.isActive !== false && (c.apiKey || c.accessToken))
      || conns.find((c) => c.apiKey || c.accessToken);
    const apiKey = activeConn?.apiKey || activeConn?.accessToken || "";
    const isAnthropic = isAnthropicCompatibleProvider(providerId);

    const headers = { Accept: "application/json" };
    const customHeaders = activeConn?.providerSpecificData?.customHeaders || node.customHeaders;
    if (customHeaders && typeof customHeaders === "object" && !Array.isArray(customHeaders)) {
      for (const [k, v] of Object.entries(customHeaders)) {
        if (k && k.trim() && v != null) headers[k.trim()] = String(v);
      }
    }
    if (apiKey) {
      if (!hasHeader(headers, "authorization")) headers["Authorization"] = `Bearer ${apiKey}`;
      if (isAnthropic && !hasHeader(headers, "x-api-key")) headers["x-api-key"] = apiKey;
    }
    if (isAnthropic && !hasHeader(headers, "anthropic-version")) {
      headers["anthropic-version"] = "2023-06-01";
    }

    const res = await fetch(`${base}/models`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(15000),
      cache: "no-store",
    });

    if (!res.ok) {
      return NextResponse.json(
        { source: "error", error: `Upstream /models returned HTTP ${res.status}`, models: [] },
        { status: 502 }
      );
    }

    const json = await res.json().catch(() => ({}));
    const rawList = Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : [];

    let filtered = rawList.filter(isTtsModel);
    if (filtered.length === 0) {
      filtered = rawList.filter((m) => /tts|speech|voice|audio/i.test(String(m?.id || m?.name || "")));
    }
    if (filtered.length === 0) {
      filtered = rawList;
    }

    const models = filtered
      .map((m) => {
        const id = String(m?.id || m?.name || "").trim();
        if (!id) return null;
        const supportedVoices = Array.isArray(m?.supported_voices)
          ? [...new Set(m.supported_voices.map((v) => String(v).trim()).filter(Boolean))]
          : [];
        return {
          id,
          name: String(m?.name || id).trim(),
          supportedVoices,
        };
      })
      .filter(Boolean)
      .sort((a, b) => a.id.localeCompare(b.id));

    return NextResponse.json({ source: "live", models });
  } catch (error) {
    return NextResponse.json(
      { source: "error", error: error?.message || "Failed to fetch models", models: [] },
      { status: 502 }
    );
  }
}
