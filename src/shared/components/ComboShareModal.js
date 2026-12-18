"use client";

import { useState, useMemo } from "react";
import Modal from "./Modal";
import Button from "./Button";
import { formatComboShare } from "@/shared/utils/comboShare";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";

export default function ComboShareModal({
  isOpen,
  onClose,
  name,
  models = [],
  health = {},
  activeProviders = [],
}) {
  const [format, setFormat] = useState("discord"); // "discord" | "plain" | "list"
  const [onlyAlive, setOnlyAlive] = useState(false);
  const [includeLatency, setIncludeLatency] = useState(true);
  const { copied, copy } = useCopyToClipboard(2000);

  const aliveCount = useMemo(
    () => models.filter((m) => health[m]?.state === "alive").length,
    [models, health]
  );

  const textToShare = useMemo(() => {
    return formatComboShare({
      name: name || "Combo",
      models,
      health,
      activeProviders,
      format,
      onlyAlive,
      includeLatency,
    });
  }, [name, models, health, activeProviders, format, onlyAlive, includeLatency]);

  const handleCopy = () => {
    copy(textToShare, "share-btn");
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      size="lg"
      title={`Share Models — ${name || "Combo"}`}
    >
      <div className="flex flex-col gap-3">
        <p className="text-xs text-text-muted">
          Copy this clean summary to share working APIs and their models in Discord, Telegram or GitHub without exposing secret keys.
        </p>

        {/* Options */}
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-black/5 dark:border-white/5 bg-black/[0.02] dark:bg-white/[0.02] p-2.5">
          {/* Format selector */}
          <div className="flex items-center gap-1 text-xs">
            <span className="text-text-muted mr-1 font-medium">Format:</span>
            {[
              { id: "discord", label: "Discord / MD" },
              { id: "plain", label: "Clean text" },
              { id: "list", label: "Raw list" },
            ].map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => setFormat(f.id)}
                className={`rounded px-2 py-0.5 font-medium transition-colors ${
                  format === f.id
                    ? "bg-primary text-white"
                    : "bg-black/5 dark:bg-white/10 text-text-muted hover:text-text-main"
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>

          {/* Filters */}
          <div className="flex items-center gap-3 text-xs">
            {aliveCount > 0 && (
              <label className="flex items-center gap-1.5 cursor-pointer text-text-muted hover:text-text-main select-none">
                <input
                  type="checkbox"
                  checked={onlyAlive}
                  onChange={(e) => setOnlyAlive(e.target.checked)}
                  className="rounded border-gray-300 text-primary focus:ring-primary"
                />
                <span>Only tested OK ({aliveCount})</span>
              </label>
            )}

            {format !== "list" && (
              <label className="flex items-center gap-1.5 cursor-pointer text-text-muted hover:text-text-main select-none">
                <input
                  type="checkbox"
                  checked={includeLatency}
                  onChange={(e) => setIncludeLatency(e.target.checked)}
                  className="rounded border-gray-300 text-primary focus:ring-primary"
                />
                <span>Include latency</span>
              </label>
            )}
          </div>
        </div>

        {/* Preview box */}
        <div className="relative">
          <textarea
            readOnly
            value={textToShare}
            rows={12}
            className="w-full rounded-lg border border-black/10 dark:border-white/10 bg-black/[0.03] dark:bg-black/40 p-3 font-mono text-xs text-text-main leading-relaxed outline-none focus:border-primary custom-scrollbar resize-none"
          />
        </div>

        {/* Actions */}
        <div className="flex items-center justify-between pt-1">
          <span className="text-[11px] text-text-muted">
            {models.length} model{models.length === 1 ? "" : "s"} total
          </span>
          <div className="flex items-center gap-2">
            <Button variant="ghost" size="sm" onClick={onClose}>
              Close
            </Button>
            <Button
              variant="primary"
              size="sm"
              icon={copied === "share-btn" ? "check" : "content_copy"}
              onClick={handleCopy}
            >
              {copied === "share-btn" ? "Copied to clipboard!" : "Copy to Clipboard"}
            </Button>
          </div>
        </div>
      </div>
    </Modal>
  );
}
