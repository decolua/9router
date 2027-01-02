"use client";

import { useLayoutEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { Button, Modal } from "@/shared/components";
import { translate } from "@/i18n/runtime";

const PLACEHOLDER = `[
  {
    "accessToken": "eyJhbGc...",
    "refreshToken": "rt_...",
    "idToken": "eyJhbGc...",
    "email": "user@example.com"
  }
]`;

function normalizeToArray(parsed) {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === "object") {
    if (Array.isArray(parsed.accounts)) return parsed.accounts;
    return [parsed];
  }
  return null;
}

export default function BulkImportCodexModal({ isOpen, onClose, onSuccess }) {
  const [jsonText, setJsonText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [parseError, setParseError] = useState("");
  const [result, setResult] = useState(null);

  const handleClose = () => {
    if (submitting) return;
    setJsonText("");
    setParseError("");
    setResult(null);
    onClose();
  };

  const activeImport = useRef(null);

  useLayoutEffect(() => {
    const stopImport = () => activeImport.current?.abort();
    window.addEventListener("pagehide", stopImport);
    return () => {
      window.removeEventListener("pagehide", stopImport);
      stopImport();
      activeImport.current = null;
    };
  }, []);

  const handleSubmit = async () => {
    if (activeImport.current) return;
    setParseError("");
    setResult(null);

    const trimmed = jsonText.trim();
    if (!trimmed) return;

    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      setParseError(translate("Invalid JSON"));
      return;
    }

    const accounts = normalizeToArray(parsed);
    if (!accounts || accounts.length === 0) {
      setParseError(translate("No accounts found in input"));
      return;
    }

    const controller = new AbortController();
    activeImport.current = controller;
    const batchSize = 100;
    const results = [];
    let next = 0;
    setSubmitting(true);
    try {
      while (next < accounts.length && !controller.signal.aborted) {
        const offset = next;
        const batch = accounts.slice(offset, offset + batchSize);
        const body = JSON.stringify({ accounts: batch });
        // A lost response may still mean the server saved the batch.
        next += batch.length;
        const res = await fetch("/api/oauth/codex/bulk-import", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body,
          signal: controller.signal,
          redirect: "error",
        });
        if (res.status === 413) {
          setParseError(`413: ${translate("Batch outcome unknown")} [${offset}–${next - 1}]. ${translate("Only unsent accounts remain in the input.")}`);
          break;
        }
        if (!res.ok) throw new Error("Request failed");
        const rows = (await res.json())?.results;
        if (!Array.isArray(rows)) throw new Error("Invalid import response");

        // Only unique, valid batch indices can confirm an outcome.
        const outcomes = new Map();
        for (const row of rows) {
          const index = row?.index;
          if (!Number.isInteger(index) || index < 0 || index >= batch.length) continue;
          const valid = row.ok === true
            ? typeof row.id === "string" && row.id.trim().length > 0
            : row.ok === false && typeof row.error === "string";
          outcomes.set(index, valid && !outcomes.has(index) ? row.ok : null);
        }
        for (const [index, ok] of outcomes) {
          if (ok !== null) results.push({ index: offset + index, ok });
        }
        if (results.length !== next || rows.length !== batch.length) {
          setParseError(translate("Incomplete or invalid import response"));
          break;
        }
      }
    } catch {
      if (activeImport.current !== controller) return;
      setParseError(translate("Request failed"));
    }
    if (activeImport.current !== controller) return;
    activeImport.current = null;
    const failed = results.filter((row) => !row.ok).length;
    const success = results.length - failed;
    const unknown = next - results.length;
    setResult({ success, failed, unknown, remaining: accounts.length - next, results });
    setJsonText(next < accounts.length ? JSON.stringify(accounts.slice(next), null, 2) : "");
    setSubmitting(false);
    if (!controller.signal.aborted && success > 0 && typeof onSuccess === "function") {
      onSuccess();
    }
  };

  const failedItems = result?.results?.filter((r) => !r.ok) || [];

  return (
    <Modal isOpen={isOpen} title={translate("Bulk Add Codex Accounts")} onClose={handleClose}>
      <div className="flex flex-col gap-4">
        <p className="text-xs text-text-muted">
          {translate(
            "Paste an array of codex account JSON objects. Each must include accessToken (and ideally refreshToken, idToken)."
          )}
        </p>

        <textarea
          className="w-full rounded border border-accent/30 bg-sidebar p-2 text-sm font-mono resize-y min-h-[240px] focus:outline-none focus:ring-1 focus:ring-primary"
          autoComplete="off"
          spellCheck={false}
          placeholder={PLACEHOLDER}
          value={jsonText}
          onChange={(e) => setJsonText(e.target.value)}
          disabled={submitting}
        />

        {parseError && (
          <p className="text-xs text-red-500 break-words">{parseError}</p>
        )}

        {result && (
          <div className="flex flex-col gap-2">
            <div
              className={`text-sm font-medium ${
                result.failed || result.unknown || result.remaining || parseError ? "text-amber-600 dark:text-amber-400" : "text-green-600 dark:text-green-400"
              }`}
            >
              {translate("Confirmed")}: {result.success + result.failed} (✓ {result.success} {translate("added")}
              {result.failed > 0 ? `, ✗ ${result.failed} ${translate("failed")}` : ""})
              {result.unknown > 0 ? `, ${translate("Unknown")}: ${result.unknown}` : ""}
              {result.remaining > 0 ? `, ${translate("Remaining in input")}: ${result.remaining}` : ""}
            </div>
            {result.unknown > 0 && (
              <p className="text-xs text-text-muted">
                {translate("Some accounts may already have been added. Check the account list before retrying. No automatic retry was made.")}
              </p>
            )}
            {failedItems.length > 0 && (
              <ul className="rounded border border-accent/20 bg-sidebar/50 p-2 text-xs font-mono max-h-40 overflow-y-auto">
                {failedItems.map((item) => (
                  <li key={item.index} className="text-red-700 dark:text-red-400">
                    [{item.index}] {translate("Import failed")}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        <div className="flex gap-2">
          <Button
            onClick={handleSubmit}
            fullWidth
            disabled={submitting || !jsonText.trim()}
          >
            {submitting ? translate("Importing...") : translate("Import All")}
          </Button>
          <Button onClick={handleClose} variant="ghost" fullWidth disabled={submitting}>
            {translate("Close")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

BulkImportCodexModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  onClose: PropTypes.func.isRequired,
  onSuccess: PropTypes.func,
};
