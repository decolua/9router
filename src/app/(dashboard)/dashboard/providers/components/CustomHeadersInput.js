"use client";

import PropTypes from "prop-types";
import { Button, Input } from "@/shared/components";

/**
 * Convert a plain { headerName: headerValue } object into editable row items.
 */
export function parseCustomHeaders(headersObj) {
  if (!headersObj || typeof headersObj !== "object" || Array.isArray(headersObj)) {
    return [];
  }
  return Object.entries(headersObj).map(([key, value]) => ({
    key: String(key),
    value: value == null ? "" : String(value),
  }));
}

/**
 * Convert editable row items into a plain { headerName: headerValue } object.
 * Returns undefined when no non-empty header key exists.
 */
export function serializeCustomHeaders(rows) {
  if (!Array.isArray(rows)) return undefined;
  const result = {};
  for (const row of rows) {
    const key = row?.key?.trim();
    if (!key) continue;
    result[key] = row?.value == null ? "" : String(row.value);
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export default function CustomHeadersInput({ rows, onChange }) {
  const handleAdd = () => {
    onChange([...(rows || []), { key: "", value: "" }]);
  };

  const handleUpdate = (index, field, val) => {
    const next = (rows || []).map((item, i) =>
      i === index ? { ...item, [field]: val } : item
    );
    onChange(next);
  };

  const handleRemove = (index) => {
    onChange((rows || []).filter((_, i) => i !== index));
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-medium text-text-main">
          Custom Headers <span className="text-text-muted font-normal">(optional)</span>
        </span>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={handleAdd}
          className="min-h-[36px]"
        >
          + Add Header
        </Button>
      </div>
      {(!rows || rows.length === 0) ? (
        <p className="text-xs text-text-muted">
          Add extra HTTP headers sent with every request (e.g. Cloudflare Access or gateway headers).
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          {rows.map((row, index) => (
            <div key={index} className="flex items-center gap-2">
              <Input
                value={row.key}
                onChange={(e) => handleUpdate(index, "key", e.target.value)}
                placeholder="Header-Name"
                aria-label={`Custom header name ${index + 1}`}
                className="flex-1"
              />
              <Input
                value={row.value}
                onChange={(e) => handleUpdate(index, "value", e.target.value)}
                placeholder="Value"
                aria-label={`Custom header value ${index + 1}`}
                className="flex-1"
              />
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => handleRemove(index)}
                aria-label={`Remove custom header ${index + 1}`}
                className="min-h-[44px] min-w-[44px] shrink-0 text-text-muted hover:text-red-500"
              >
                ✕
              </Button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

CustomHeadersInput.propTypes = {
  rows: PropTypes.arrayOf(
    PropTypes.shape({
      key: PropTypes.string,
      value: PropTypes.string,
    })
  ).isRequired,
  onChange: PropTypes.func.isRequired,
};
