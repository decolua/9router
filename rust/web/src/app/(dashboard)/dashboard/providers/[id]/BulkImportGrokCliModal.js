"use client";

import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { Modal, Button } from "@/shared/components";
import { translate } from "@/i18n/runtime";

const PLACEHOLDER = `[
  {
    "access_token": "eyJ0eXAiOiJhdCtqd3Qi...",
    "refresh_token": "LZhriF9bf88pPykpXCuZ9...",
    "id_token": "eyJ0eXAiOiJKV1QiLCJhbGci...",
    "email": "account1@example.com"
  },
  {
    "access_token": "eyJ0eXAiOiJhdCtqd3Qi...",
    "refresh_token": "LZhriF9bf88pPykpXCuZ9...",
    "id_token": "eyJ0eXAiOiJKV1QiLCJhbGci...",
    "email": "account2@example.com"
  }
]`;

function parseAccountsInput(rawText) {
  const trimmed = rawText.trim();
  if (!trimmed) return [];

  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (initialErr) {
    // If direct parse failed, try handling concatenated or comma-separated JSON objects
    try {
      let fixed = trimmed;
      if (!fixed.startsWith("[")) {
        fixed = fixed.replace(/\}\s*,\s*\{/g, "},{").replace(/\}\s*\{/g, "},{");
        if (fixed.endsWith(",")) fixed = fixed.slice(0, -1);
        fixed = `[${fixed}]`;
      }
      parsed = JSON.parse(fixed);
    } catch {
      throw initialErr;
    }
  }

  if (Array.isArray(parsed)) {
    return parsed;
  }
  if (parsed && typeof parsed === "object") {
    if (Array.isArray(parsed.accounts)) return parsed.accounts;
    return [parsed];
  }

  throw new Error("Input must be a JSON object or array of objects");
}

export default function BulkImportGrokCliModal({ isOpen, onClose, onSuccess }) {
  const [jsonText, setJsonText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [parseError, setParseError] = useState("");
  const [result, setResult] = useState(null);
  const [isDragging, setIsDragging] = useState(false);
  const [fileCountInfo, setFileCountInfo] = useState(null);
  const fileInputRef = useRef(null);

  const activeRead = useRef(null);
  const activeImport = useRef(null);

  const clearSession = useCallback(() => {
    activeRead.current = null;
    activeImport.current?.abort();
    activeImport.current = null;
    setSubmitting(false);
    setJsonText("");
    setParseError("");
    setResult(null);
    setFileCountInfo(null);
    setIsDragging(false);
  }, []);

  const handleClose = () => {
    if (activeImport.current) return;
    clearSession();
    onClose();
  };

  const processFiles = async (files) => {
    if (!isOpen || activeImport.current || !files?.length) return;
    const read = Symbol();
    activeRead.current = read;
    setParseError("");
    const jsonFiles = Array.from(files).filter(
      (file) => file.name.endsWith(".json") || file.type === "application/json" || file.type === ""
    );

    if (jsonFiles.length === 0) {
      setParseError(translate("Please select valid .json files"));
      return;
    }

    try {
      const allAccounts = [];
      for (const file of jsonFiles) {
        const text = await file.text();
        if (activeRead.current !== read) return;
        const accountsFromFile = parseAccountsInput(text);
        if (Array.isArray(accountsFromFile)) {
          allAccounts.push(...accountsFromFile);
        } else if (accountsFromFile) {
          allAccounts.push(accountsFromFile);
        }
      }

      if (allAccounts.length === 0) {
        setParseError(translate("No accounts found in selected files"));
        return;
      }

      setJsonText(JSON.stringify(allAccounts, null, 2));
      setFileCountInfo({
        filesCount: jsonFiles.length,
        accountsCount: allAccounts.length,
      });
    } catch {
      if (activeRead.current === read) setParseError(translate("Error reading files"));
    }
  };

  const handleFileInputChange = (e) => {
    processFiles(e.target.files);
    if (e.target) e.target.value = "";
  };

  const handleDragOver = (e) => {
    e.preventDefault();
    if (!submitting) setIsDragging(true);
  };

  const handleDragLeave = (e) => {
    e.preventDefault();
    setIsDragging(false);
  };

  const handleDrop = (e) => {
    e.preventDefault();
    setIsDragging(false);
    if (!submitting && e.dataTransfer?.files?.length > 0) {
      processFiles(e.dataTransfer.files);
    }
  };

  useLayoutEffect(() => {
    if (!isOpen) {
      clearSession();
      return;
    }
    window.addEventListener("pagehide", clearSession);
    return () => {
      window.removeEventListener("pagehide", clearSession);
      activeRead.current = null;
      activeImport.current?.abort();
      activeImport.current = null;
    };
  }, [isOpen, clearSession]);

  const handleSubmit = async () => {
    if (!isOpen || activeImport.current) return;
    activeRead.current = null;
    setParseError("");
    setResult(null);

    let accounts;
    try {
      accounts = parseAccountsInput(jsonText);
    } catch {
      setParseError(translate("Invalid JSON"));
      return;
    }

    if (!accounts || accounts.length === 0) {
      setParseError(translate("No accounts found in input"));
      return;
    }

    const controller = new AbortController();
    activeImport.current = controller;
    const batchSize = 100;
    const results = [];
    let next = 0;
    let received413 = false;
    setSubmitting(true);
    try {
      while (next < accounts.length && !controller.signal.aborted) {
        const offset = next;
        const batch = accounts.slice(offset, offset + batchSize);
        const body = JSON.stringify({ accounts: batch });
        // A lost response does not mean the refresh tokens are safe to reuse.
        next += batch.length;
        const res = await fetch("/api/oauth/grok-cli/bulk-import", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body,
          signal: controller.signal,
          redirect: "error",
        });
        if (res.status === 413) {
          received413 = true;
          break;
        }
        const rows = res.ok ? (await res.json())?.results : null;
        if (!Array.isArray(rows) || rows.length !== batch.length || rows.some((row, index) =>
          row?.index !== index || (row.ok === true
            ? typeof row.id !== "string" || !row.id.trim()
            : row.ok !== false || typeof row.error !== "string")
        )) {
          throw new Error("Invalid import response");
        }
        results.push(...rows.map(({ index, ok }) => ({ index: offset + index, ok })));
      }
    } catch {
      if (activeImport.current !== controller) return;
    }
    if (activeImport.current !== controller) return;
    activeImport.current = null;
    const failed = results.filter((row) => !row.ok).length;
    const success = results.length - failed;
    const unknown = next - results.length;
    if (received413 || unknown || next < accounts.length) {
      const reason = received413
        ? translate("413: Batch outcome unknown. Check accounts before retrying. Only unsent accounts remain in the input.")
        : translate("Import interrupted. Check accounts before retrying.");
      const range = unknown ? ` [${results.length}–${next - 1}]` : "";
      setParseError(`${reason} ${translate("Confirmed")}: ${results.length} (${success} ${translate("imported")}, ${failed} ${translate("failed")}). ${translate("Unknown")}: ${unknown}${range}. ${translate("Remaining in input")}: ${accounts.length - next}.`);
    }
    setResult({ total: results.length, success, failed, results });
    setJsonText(next < accounts.length ? JSON.stringify(accounts.slice(next), null, 2) : "");
    setFileCountInfo(null);
    setSubmitting(false);
    if (!controller.signal.aborted && success > 0 && typeof onSuccess === "function") {
      onSuccess();
    }
  };

  const failedItems = result?.results?.filter((r) => !r.ok) || [];

  return (
    <Modal isOpen={isOpen} title={translate("Bulk Add Grok CLI Accounts")} onClose={handleClose}>
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-text-muted">
            {translate("Upload multiple .json files or paste JSON array / object.")}
          </p>
          <input
            ref={fileInputRef}
            type="file"
            accept=".json,application/json"
            multiple
            className="hidden"
            onChange={handleFileInputChange}
          />
          <Button
            type="button"
            size="sm"
            variant="secondary"
            icon="upload_file"
            onClick={() => fileInputRef.current?.click()}
            disabled={submitting}
          >
            {translate("Upload JSON Files")}
          </Button>
        </div>

        <div
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          className={`relative rounded border transition-colors ${
            isDragging
              ? "border-primary bg-primary/10 ring-2 ring-primary/30"
              : "border-accent/30 bg-sidebar"
          }`}
        >
          <textarea
            className="w-full rounded bg-transparent p-2.5 text-sm font-mono resize-y min-h-[240px] focus:outline-none focus:ring-1 focus:ring-primary"
            autoComplete="off"
            spellCheck={false}
            placeholder={PLACEHOLDER}
            value={jsonText}
            onChange={(e) => {
              activeRead.current = null;
              setJsonText(e.target.value);
              setFileCountInfo(null);
            }}
            disabled={submitting}
          />

          {isDragging && (
            <div className="absolute inset-0 flex flex-col items-center justify-center bg-sidebar/90 rounded pointer-events-none backdrop-blur-xs">
              <span className="material-symbols-outlined text-3xl text-primary mb-1">upload_file</span>
              <span className="text-sm font-medium text-primary">
                {translate("Drop .json files here")}
              </span>
            </div>
          )}
        </div>

        {fileCountInfo && (
          <div className="flex items-center gap-1.5 text-xs text-green-600 dark:text-green-400 font-medium bg-green-500/10 border border-green-500/20 px-2.5 py-1.5 rounded">
            <span className="material-symbols-outlined text-sm">check_circle</span>
            <span>
              {translate("Loaded")} {fileCountInfo.accountsCount} {translate("account(s) from")}{" "}
              {fileCountInfo.filesCount} {translate("file(s)")}
            </span>
          </div>
        )}

        {parseError && (
          <p className="text-xs text-red-500 break-words">{parseError}</p>
        )}

        {result && result.failed > 0 && (
          <div className="flex flex-col gap-2">
            <div className="text-sm font-medium text-amber-600 dark:text-amber-400">
              ✗ {result.failed} {translate("failed")}
            </div>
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
