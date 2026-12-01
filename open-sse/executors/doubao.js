import { BaseExecutor } from "./base.js";
import { DOUBAO_UPSTREAM_HEADERS } from "../config/doubaoConstants.js";
import { buildDoubaoBody, buildDoubaoUrl } from "../utils/doubaoRequest.js";
import { transformDoubaoStream } from "../utils/doubaoStream.js";
import { getModelMeta, getModelUpstreamId } from "../config/providerModels.js";
import { stripThinkingSuffix } from "../translator/concerns/thinkingUnified.js";
import { doubaoDebug, doubaoError } from "../utils/doubaoDebug.js";

const ALIAS = "dbw";

function modelIdOf(provider, model) {
  const value = String(model || "");
  return value.startsWith(`${provider}/`) ? value.slice(provider.length + 1) : value;
}

export class DoubaoExecutor extends BaseExecutor {
  constructor(provider = ALIAS) {
    super(provider, {});
    this.noAuth = true;
    // BaseExecutor calls buildUrl → transformRequest → buildHeaders synchronously
    // before its first await, so this handoff never spans an await. The base
    // contract is unchanged; execute() clears the value in finally.
    this.requestDeviceId = null;
  }

  buildUrl(_model, _stream, _urlIndex, credentials) {
    this.requestDeviceId = credentials.providerSpecificData.deviceId;
    return buildDoubaoUrl(credentials.providerSpecificData);
  }

  buildHeaders(credentials, stream) {
    return {
      ...DOUBAO_UPSTREAM_HEADERS,
      "Content-Type": "application/json",
      ...(stream ? { Accept: "text/event-stream" } : {}),
      Cookie: credentials.accessToken,
    };
  }

  transformRequest(model, body) {
    const modelId = modelIdOf(this.provider, model || body?.model);
    const meta = getModelMeta(ALIAS, modelId);
    const modelItemKey = stripThinkingSuffix(getModelUpstreamId(ALIAS, modelId, body));
    doubaoDebug("executor.request", {
      model: modelId,
      upstream: modelItemKey,
      messages: Array.isArray(body?.messages) ? body.messages.length : 0,
      reasoningEffort: body?.reasoning_effort,
      memoryProfile: meta?.memoryProfile,
      totalWindowSize: meta?.totalWindowSize,
    });
    return buildDoubaoBody({
      messages: body?.messages || [],
      modelItemKey,
      reasoningEffort: body?.reasoning_effort,
      memoryProfile: meta?.memoryProfile,
      totalWindowSize: meta?.totalWindowSize,
      itemId: meta?.itemId,
      defaultLevel: meta?.defaultLevel,
    });
  }

  async execute(args) {
    try {
      doubaoDebug("executor.execute.start", {
        model: args.model,
        stream: args.stream,
        messages: Array.isArray(args.body?.messages) ? args.body.messages.length : 0,
      });
      const result = await super.execute(args);
      const contentType = result.response.headers.get("content-type") || "";
      doubaoDebug("executor.upstream", {
        model: args.model,
        status: result.response.status,
        contentType,
        hasBody: Boolean(result.response.body),
      });
      if (!result.response.ok) return result;
      if (!contentType.toLowerCase().includes("text/event-stream") || !result.response.body) {
        let bodyText = "";
        try {
          bodyText = await result.response.text();
        } catch {
          try {
            await result.response.body?.cancel?.();
          } catch {
            // body already consumed or locked; nothing left to release
          }
        }
        doubaoDebug("executor.non_sse.body", { model: args.model, body: bodyText });
        doubaoError("executor.non_sse", new Error("Doubao returned a non-SSE response"), {
          model: args.model,
          status: result.response.status,
          contentType,
        });
        throw new Error("Doubao returned a non-SSE response");
      }
      return {
        ...result,
        response: new Response(
          transformDoubaoStream(result.response.body, { model: args.model, signal: args.signal }),
          {
            status: result.response.status,
            headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
          }
        ),
      };
    } catch (error) {
      if (error?.code !== "DOUBAO_INVALID_REQUEST") {
        doubaoError("executor.fail", error, { model: args.model });
        throw error;
      }
      doubaoError("executor.invalid_request", error, { model: args.model });
      return {
        response: Response.json(
          { error: { message: error.message, type: "invalid_request_error" } },
          { status: 400 }
        ),
        url: "",
        headers: { "Content-Type": "application/json" },
        transformedBody: null,
      };
    } finally {
      this.requestDeviceId = null;
    }
  }
}

export default DoubaoExecutor;
