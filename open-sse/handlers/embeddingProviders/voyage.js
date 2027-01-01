import voyage, { voyageEmbedding } from "../../providers/registry/voyage-ai.js";
import createOpenAIEmbeddingAdapter from "./openai.js";

const adapter = {
  ...createOpenAIEmbeddingAdapter(voyage.id),

  resolveInputType(value) {
    if (value == null) return null;
    const type = typeof value === "string" ? value.trim().toLowerCase() : "";
    if (!voyageEmbedding.inputTypes.includes(type)) {
      throw new Error("Voyage input_type must be query or document");
    }
    return type;
  },

  buildBody(model, { input, input_type, dimensions, encoding_format }) {
    const entry = voyage.models.find(m => m.id === model);
    if (entry && entry.kind !== "embedding") {
      throw new Error("Expected a Voyage embedding model");
    }
    if (Array.isArray(input) && (!input.length || input.length > voyageEmbedding.maxInputs ||
      input.some(text => typeof text !== "string"))) {
      throw new Error(`Voyage input must contain 1 to ${voyageEmbedding.maxInputs} strings`);
    }
    const body = { model, input };
    if (input_type) body.input_type = input_type;
    // Voyage returns floats by default. Only base64 is a valid explicit encoding.
    if (encoding_format === "base64") body.encoding_format = encoding_format;
    else if (encoding_format != null && encoding_format !== "float") {
      throw new Error("Voyage encoding_format must be float or base64");
    }
    if (dimensions != null && dimensions !== "") {
      const size = typeof dimensions === "string" ? Number(dimensions) : dimensions;
      if (entry?.outputDimensions?.includes(size)) body.output_dimension = size;
      else if (!entry || size !== voyageEmbedding.defaultDimension) {
        throw new Error("Unsupported dimensions for this Voyage model");
      }
    }
    return body;
  },

  normalize(response) {
    // Voyage counts input tokens only. Preserve existing counters when supplied.
    const usage = response.usage;
    if (!Number.isSafeInteger(usage?.total_tokens) || usage.total_tokens < 0 ||
      usage.estimated || usage.completion_tokens || usage.output_tokens ||
      usage.prompt_tokens != null || usage.input_tokens != null) return response;
    return { ...response, usage: { ...usage, prompt_tokens: usage.total_tokens } };
  },
};

export default adapter;
