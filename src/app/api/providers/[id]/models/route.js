import { NextResponse } from "next/server";
import { getProviderConnectionById, getProviderNodeById } from "@/models";

export const dynamic = "force-dynamic";
import { isOpenAICompatibleProvider, isAnthropicCompatibleProvider } from "@/shared/constants/providers";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { fetchCompatibleProviderModels } from "@/lib/compatibleProviderModels.js";

const GEMINI_CLI_MODELS_URL = "https://cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels";

import { PROVIDER_MODELS_CONFIG, MODELS_TIMEOUT_MS } from "@/lib/modelSync/providerModelsConfig.js";
/**
 * GET /api/providers/[id]/models - Get models list from provider
 */
export async function GET(request, { params }) {
  try {
    const { id } = await params;
    const connection = await getProviderConnectionById(id);

    if (!connection) {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 });
    }

    if (isOpenAICompatibleProvider(connection.provider)) {
      const node = connection.providerSpecificData?.baseUrl
        ? null
        : await getProviderNodeById(connection.provider);
      const result = await fetchCompatibleProviderModels(connection, node);
      if (result.error) {
        return NextResponse.json({ error: result.error }, { status: result.status || 500 });
      }

      return NextResponse.json({
        provider: connection.provider,
        connectionId: connection.id,
        models: result.models,
      });
    }

    if (isAnthropicCompatibleProvider(connection.provider)) {
      const node = connection.providerSpecificData?.baseUrl
        ? null
        : await getProviderNodeById(connection.provider);
      const result = await fetchCompatibleProviderModels(connection, node);
      if (result.error) {
        return NextResponse.json({ error: result.error }, { status: result.status || 500 });
      }

      return NextResponse.json({
        provider: connection.provider,
        connectionId: connection.id,
        models: result.models,
      });
    }

    const config = PROVIDER_MODELS_CONFIG[connection.provider];
    if (!config) {
      return NextResponse.json(
        { error: `Provider ${connection.provider} does not support models listing` },
        { status: 400 }
      );
    }

    // Config-driven custom resolver path (OAuth refresh, non-OpenAI shape, etc.)
    if (typeof config.customResolver === "function") {
      const ctrl = new AbortController();
      const guard = setTimeout(() => ctrl.abort(), MODELS_TIMEOUT_MS);
      let result;
      try {
        result = await Promise.race([
          config.customResolver(connection, { signal: ctrl.signal }),
          new Promise((_, reject) =>
            setTimeout(
              () => reject(Object.assign(new Error("Model list fetch timed out"), { name: "TimeoutError" })),
              MODELS_TIMEOUT_MS
            )
          ),
        ]);
      } finally {
        clearTimeout(guard);
      }
      if (result.error) {
        return NextResponse.json({ error: result.error }, { status: result.status || 500 });
      }
      return NextResponse.json({
        provider: connection.provider,
        connectionId: connection.id,
        models: result.models,
        ...(result.warning ? { warning: result.warning } : {})
      });
    }

    // Get auth token
    const token = connection.providerSpecificData?.copilotToken || connection.accessToken || connection.apiKey;
    if (!token) {
      return NextResponse.json({ error: "No valid token found" }, { status: 401 });
    }

    // Build request URL
    let url = config.url;
    if (config.authQuery) {
      url += `?${config.authQuery}=${token}`;
    }

    // Build headers
    const headers = { ...config.headers };
    if (config.authHeader && !config.authQuery) {
      headers[config.authHeader] = (config.authPrefix || "") + token;
    }

    // Make request
    const fetchOptions = {
      method: config.method,
      headers
    };

    if (config.body && config.method === "POST") {
      fetchOptions.body = JSON.stringify(config.body);
    }

    const response = await fetch(url, withModelTimeout(fetchOptions));

    if (!response.ok) {
      const errorText = await response.text();
      console.log(`Error fetching models from ${connection.provider}:`, errorText);
      return NextResponse.json(
        { error: `Failed to fetch models: ${response.status}` },
        { status: response.status }
      );
    }

    const data = await response.json();
    const models = config.parseResponse(data);

    return NextResponse.json({
      provider: connection.provider,
      connectionId: connection.id,
      models
    });
  } catch (error) {
    if (error?.name === "TimeoutError") {
      return NextResponse.json(
        { error: `The provider did not answer within ${MODELS_TIMEOUT_MS / 1000} seconds` },
        { status: 504 }
      );
    }
    console.log("Error fetching provider models:", error);
    return NextResponse.json({ error: "Failed to fetch models" }, { status: 500 });
  }
}
