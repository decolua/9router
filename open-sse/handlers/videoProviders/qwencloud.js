// QwenCloud / DashScope Async Video Generation adapter
// Supports: happyhorse-1.1-t2v (and future DashScope video-synthesis models)
// Submit: POST {host}/api/v1/services/aigc/video-generation/video-synthesis (X-DashScope-Async: enable)
// Poll:   GET  {host}/api/v1/tasks/{task_id}
import { resolveQwencloudBaseHost } from "../../providers/qwencloudHost.js";

const SUPPORTED_ACTIONS = new Set(["generations"]);

function mapDashScopeStatus(taskStatus) {
  const s = String(taskStatus || "").toUpperCase();
  if (s === "SUCCEEDED") return "completed";
  if (s === "FAILED" || s === "CANCELED" || s === "UNKNOWN") return "failed";
  return "pending";
}

function toDashScopeVideoBody(parsed) {
  const input = parsed.input && typeof parsed.input === "object"
    ? { ...parsed.input }
    : {};
  if (!input.prompt && parsed.prompt) input.prompt = parsed.prompt;
  if (!input.img_url && (parsed.image || parsed.image_url)) {
    input.img_url = parsed.image || parsed.image_url;
  }

  const parameters = parsed.parameters && typeof parsed.parameters === "object"
    ? { ...parsed.parameters }
    : {};
  if (parsed.resolution && !parameters.resolution) parameters.resolution = parsed.resolution;
  if ((parsed.ratio || parsed.aspect_ratio) && !parameters.ratio) {
    parameters.ratio = parsed.ratio || parsed.aspect_ratio;
  }
  if ((parsed.duration ?? parsed.seconds) !== undefined && parameters.duration === undefined) {
    parameters.duration = Number(parsed.duration ?? parsed.seconds);
  }
  if (parsed.seed !== undefined && parameters.seed === undefined) {
    parameters.seed = Number(parsed.seed);
  }
  if (parsed.prompt_extend !== undefined && parameters.prompt_extend === undefined) {
    parameters.prompt_extend = Boolean(parsed.prompt_extend);
  }

  // Defaults matching QwenCloud HappyHorse-1.1-T2V specification
  if (!parameters.resolution) parameters.resolution = "720P";
  if (!parameters.ratio) parameters.ratio = "16:9";
  if (parameters.duration === undefined) parameters.duration = 5;

  return {
    model: parsed.model,
    input,
    parameters,
  };
}

function fromDashScopeTask(json) {
  const out = json?.output;
  if (!out || typeof out !== "object") return json;

  const id = out.task_id || json.request_id || null;
  const status = mapDashScopeStatus(out.task_status);
  const base = {
    id,
    request_id: id,
    status,
    task_status: out.task_status || null,
  };

  if (status === "failed") {
    return {
      ...base,
      error: {
        code: out.code || json.code || "TASK_FAILED",
        message: out.message || json.message || "Video generation failed",
      },
    };
  }

  if (status === "completed") {
    const videoUrl = out.video_url || out.url || null;
    return {
      ...base,
      video: videoUrl ? { url: videoUrl, mime_type: "video/mp4" } : null,
      ...(out.actual_prompt ? { revised_prompt: out.actual_prompt } : {}),
    };
  }

  return base;
}

export default {
  buildRequest({ action, requestId, rawBody, contentType, credentials, token }) {
    const host = resolveQwencloudBaseHost(credentials);
    const authHeaders = {
      Accept: "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };

    if (requestId) {
      return {
        method: "GET",
        url: `${host}/api/v1/tasks/${encodeURIComponent(requestId)}`,
        headers: authHeaders,
      };
    }

    if (!SUPPORTED_ACTIONS.has(action)) {
      return { error: `QwenCloud video supports 'generations' only (got '${action}')` };
    }
    if (contentType && !contentType.includes("application/json")) {
      return { error: "QwenCloud video requires an application/json body" };
    }

    let parsed;
    try {
      parsed = JSON.parse(typeof rawBody === "string" ? rawBody : rawBody.toString("utf8"));
    } catch {
      return { error: "Invalid JSON body" };
    }
    if (!parsed.model) {
      return { error: "QwenCloud video requires a model (e.g. qwencloud/happyhorse-1.1-t2v)" };
    }
    if (!parsed.prompt && !parsed.input?.prompt) {
      return { error: "QwenCloud video requires a prompt" };
    }

    return {
      method: "POST",
      url: `${host}/api/v1/services/aigc/video-generation/video-synthesis`,
      headers: {
        ...authHeaders,
        "Content-Type": "application/json",
        "X-DashScope-Async": "enable",
      },
      body: JSON.stringify(toDashScopeVideoBody(parsed)),
    };
  },

  transformResponse: fromDashScopeTask,
};
