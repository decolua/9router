export const DEBUG_FILES = new Set([
  "1_req_client.json",
  "2_req_source.json",
  "3_req_openai.json",
  "4_req_target.json",
  "5_res_provider.txt",
  "6_res_openai.txt",
  "7_res_client.txt",
  "7_res_client.json",
]);

const MASK = "[REDACTED]";
const PUBLIC_HEADERS = new Set([
  "accept", "accept-encoding", "accept-language", "content-type", "content-length",
  "user-agent", "host", "connection", "cache-control", "anthropic-version", "anthropic-beta",
  "content-encoding", "transfer-encoding", "openai-version", "x-amz-target", "tokentype",
]);
const SECRET_FIELD = /(?:authorization|apikey|accesskey|subscriptionkey|token|secret|password|privatekey|cookie|bearer)$|^(?:key|credentials)$/i;
const SECRET_PARAM = /^(?:code|sig|session_id)$|(?:signature|credential)$/i;

function isSecretField(name) {
  return /(?:^|[-_.])auth$/i.test(name) || SECRET_FIELD.test(name.replace(/[-_.\s]/g, ""));
}

// Catch values embedded in provider-specific fields, not just standard auth headers.
function collectSecrets(credentials, secrets = new Set()) {
  for (const [name, value] of Object.entries(credentials)) {
    if (value && typeof value === "object") collectSecrets(value, secrets);
    if (typeof value !== "string" || !value || !isSecretField(name)) continue;
    secrets.add(value);
    secrets.add(encodeURIComponent(value));
  }
  return secrets;
}

function maskValues(text, secrets) {
  for (const secret of secrets) text = text.replaceAll(secret, MASK);
  return text;
}

function redactText(text, secrets) {
  return maskValues(text, secrets)
    .replace(/(https?:\/\/)[^/?#\s]*@/gi, `$1${MASK}@`)
    .replace(/([?&#])([^?&#=\s]+)=([^&#\s]*)/g, (match, prefix, name) => {
      const key = new URLSearchParams(`${name}=`).keys().next().value;
      return SECRET_PARAM.test(key) || isSecretField(key) ? `${prefix}${name}=${MASK}` : match;
    })
    .replace(/\b(Bearer)[ \t]+[^\s,;"']+/gi, `$1 ${MASK}`)
    .replace(/^([ \t]*[\w.-]+)[ \t]*[:=].*$/gm, (match, key) => isSecretField(key) ? `${key}: ${MASK}` : match);
}

export function redactDebugData(data, credentials = {}) {
  const secrets = collectSecrets(credentials);

  function visit(value, parent) {
    if (typeof value === "string") return redactText(value, secrets);
    if (!value || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map(item => visit(item, parent));

    return Object.fromEntries(Object.entries(value).map(([name, field]) => {
      const key = name.toLowerCase();
      // Keep JSON Schema property definitions and numeric token counters intact.
      if (parent === "properties" && (field?.type || field?.$ref)) return [name, visit(field, key)];
      if (/^(?:raw|request|response|extra|custom)?headers$/i.test(key)) {
        if (!field || typeof field !== "object" || Array.isArray(field)) return [name, MASK];
        return [name, Object.fromEntries(Object.entries(field).map(([header, entry]) => [
          header, PUBLIC_HEADERS.has(header.toLowerCase()) ? visit(entry) : MASK,
        ]))];
      }
      if (key === "token" && typeof value.logprob === "number") return [name, visit(field)];
      if (key === "key" && typeof field !== "string") return [name, visit(field, key)];
      if (isSecretField(name) && !(key === "token" && typeof field === "number")) return [name, MASK];
      return [name, visit(field, key)];
    }));
  }

  return visit(data);
}

function redactJson(text, indent) {
  return JSON.stringify(redactDebugData(JSON.parse(text)), null, indent);
}

export function redactDebugFile(file, content) {
  if (file.endsWith(".json")) return redactJson(content, 2);
  if (/^\s*[{[]/.test(content) && content.trim() !== "[DONE]") {
    try {
      return redactJson(content, 2);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      // Some providers send newline-delimited JSON instead of SSE.
      return content.replace(/[^\r\n]+/g, line => line.trim() ? redactJson(line) : line);
    }
  }

  // Preserve SSE framing, line endings and the completion marker.
  return content.replace(/[^\r\n]+/g, line => {
    const prefix = line.match(/^[ \t]*data:[ \t]*/)?.[0];
    if (!prefix) return redactDebugData(line);
    const payload = line.slice(prefix.length);
    if (payload.trim() === "[DONE]") return line;
    return prefix + (/^[{[]/.test(payload) ? redactJson(payload) : redactDebugData(payload));
  });
}

// A provider may echo a credential across two network chunks. Keep normal SSE lines streaming.
export function redactProviderStream(stream, credentials) {
  const secrets = collectSecrets(credentials);
  if (!stream || !secrets.size) return stream;
  let overlap = 0;
  let multiline = false;
  for (const secret of secrets) {
    overlap = Math.max(overlap, secret.length - 1);
    multiline ||= secret.includes("\n");
  }
  let pending = "";
  return stream.pipeThrough(new TextDecoderStream()).pipeThrough(new TransformStream({
    transform(chunk, controller) {
      const text = maskValues(pending + chunk, secrets);
      const lineEnd = multiline ? 0 : text.lastIndexOf("\n") + 1;
      let end = Math.max(lineEnd, text.length - overlap);
      if (end && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
      if (end) controller.enqueue(text.slice(0, end));
      pending = text.slice(end);
    },
    flush(controller) {
      if (pending) controller.enqueue(pending);
    },
  })).pipeThrough(new TextEncoderStream());
}
