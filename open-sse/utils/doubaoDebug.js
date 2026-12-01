const ENABLED = /^(1|true|yes)$/i.test(String(process.env.DOUBAO_DEBUG || ""));
const SENSITIVE_KEY = /(cookie|authorization|token|secret|password|credential|sessionid)/i;
const SECRET_TEXT = /((?:sessionid|sid_tt|passport_csrf_token|access_token|refresh_token|authorization)\s*[=:]\s*)([^;,\s"']+)/gi;
const MAX_TEXT = 300;

function scrubText(value) {
  return String(value).replace(SECRET_TEXT, "$1[REDACTED]").slice(0, MAX_TEXT);
}

function serialize(key, value, depth = 0) {
  if (value === null || value === undefined) return String(value);
  // Numbers and booleans cannot carry a credential, so keep them even under
  // sensitive-looking names (e.g. hasToken, cookieCount) for diagnostics.
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (SENSITIVE_KEY.test(key)) return '"[REDACTED]"';
  if (typeof value === "string") return JSON.stringify(scrubText(value));
  if (value instanceof Error) {
    return JSON.stringify({
      name: value.name,
      message: scrubText(value.message),
      code: value.code,
      status: value.statusCode,
    });
  }
  if (depth >= 2) return '"[object]"';
  if (Array.isArray(value)) {
    return `[${value.slice(0, 10).map((item) => serialize("", item, depth + 1)).join(",")}]`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value)
      .slice(0, 20)
      .map(([name, item]) => `${JSON.stringify(name)}:${serialize(name, item, depth + 1)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(scrubText(value));
}

/** Debug-only structured log. Enable with DOUBAO_DEBUG=1; never pass credentials as free text. */
export function doubaoDebug(stage, fields = {}) {
  if (!ENABLED) return;
  const detail = Object.entries(fields)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}=${serialize(key, value)}`)
    .join(" ");
  console.log(`[doubao] ${new Date().toISOString()} ${stage}${detail ? ` ${detail}` : ""}`);
}

export function doubaoError(stage, error, fields = {}) {
  doubaoDebug(stage, {
    ...fields,
    error: error?.message || String(error),
    errorName: error?.name,
    code: error?.code,
    cause: error?.cause?.code || error?.cause?.message,
    status: error?.statusCode,
  });
}

export const isDoubaoDebugEnabled = ENABLED;
