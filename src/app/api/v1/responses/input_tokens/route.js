import { nativeError, nativeModelRequest, nativeOptions } from "@/sse/services/nativeModelRequest.js";

export const OPTIONS = nativeOptions;
const fields = new Set(["model", "input", "instructions", "tools", "tool_choice", "parallel_tool_calls",
  "reasoning", "text", "truncation", "access_programs"]);

// A router key does not establish ownership of an account's stored resources.
function referencesStoredInput(value) {
  if (!value || typeof value !== "object") return false;
  return value.type === "item_reference" || value.file_id != null || value.vector_store_ids != null ||
    Object.values(value).some(referencesStoredInput);
}

export function POST(request) {
  return nativeModelRequest(request, "openai", async () => {
    const body = await request.json();
    const requested = body?.model;
    const model = typeof requested === "string" && requested.replace(/^openai\//, "");
    if (!model || !/^[\w.-][\w.:-]*$/.test(model) ||
        (typeof body.input !== "string" && !Array.isArray(body.input))) {
      return nativeError(400, "Expected an OpenAI model and text or message input");
    }
    if (Object.keys(body).some(k => !fields.has(k)) || referencesStoredInput(body.input) || referencesStoredInput(body.tools)) {
      return nativeError(400, "Use inline input and token-counting parameters only");
    }
    return {
      model, requested, url: "https://api.openai.com/v1/responses/input_tokens",
      body: JSON.stringify({ ...body, model }),
      authorize: account => account.apiKey && { Authorization: "Bearer " + account.apiKey },
      async accept(result, type, headers) {
        if (type !== "application/json") return null;
        const { input_tokens } = await result.json();
        if (!Number.isSafeInteger(input_tokens) || input_tokens < 0) return null;
        return Response.json({ object: "response.input_tokens", input_tokens }, { headers });
      },
    };
  });
}
