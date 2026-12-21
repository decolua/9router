"use client";

import Link from "next/link";
import Image from "next/image";
import { useState } from "react";
import { cn } from "@/shared/utils/cn";

// Derive simple connected/configured/not-installed status from API payload
function getStatus(status, tool) {
  if (tool?.configType === "guide") return { label: "Guide", dot: "bg-info", cls: "bg-info/10 text-info border-info/20" };
  if (!status) return { label: "Unknown", dot: "bg-text-muted/50", cls: "bg-surface-3 text-text-muted border-border-subtle" };
  if (!status.installed) return { label: "Not installed", dot: "bg-text-muted/50", cls: "bg-surface-3 text-text-muted border-border-subtle" };
  if (status.has9Router) return { label: "Connected", dot: "bg-success", cls: "bg-success/10 text-success border-success/20" };
  return { label: "Not configured", dot: "bg-warning", cls: "bg-warning/10 text-warning border-warning/20" };
}

// CLIs the image no longer ships; the server downloads them on first use.
const INSTALLABLE = new Set(["opencode", "freebuff"]);

export default function ToolSummaryCard({ toolId, tool, status }) {
  const s = getStatus(status, tool);
  const [installing, setInstalling] = useState(false);
  const [installError, setInstallError] = useState("");

  async function runInstall(e) {
    e.preventDefault();
    e.stopPropagation();
    setInstalling(true);
    setInstallError("");
    try {
      const res = await fetch(`/api/cli-tools/${toolId}/install`, { method: "POST" });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        setInstallError(body.error || "Install failed to start");
        return;
      }
      // Poll until the install finishes, then refresh the card state.
      for (;;) {
        await new Promise((r) => setTimeout(r, 4000));
        const poll = await fetch(`/api/cli-tools/${toolId}/install`);
        const st = await poll.json().catch(() => ({}));
        if (!st.running) {
          if (st.lastError) setInstallError(st.lastError);
          window.location.reload();
          return;
        }
      }
    } catch (error) {
      setInstallError(error?.message || "Install failed");
    } finally {
      setInstalling(false);
    }
  }

  const showInstall = INSTALLABLE.has(toolId) && !status?.installed;

  return (
    <Link href={`/dashboard/cli-tools/${toolId}`} className="block group">
      <div className={cn(
        "relative h-full overflow-hidden rounded-[var(--r-card)]",
        "bg-surface border border-border-subtle shadow-[var(--elev-1)]",
        "p-4 transition-all duration-200 hover:border-primary/50 hover:shadow-[var(--elev-2)]",
        "chrome-interactive"
      )}>
        <div className="flex items-start gap-3">
          <div className="provider-logo-frame flex size-11 shrink-0 items-center justify-center p-1">
            {tool.image ? (
              <Image src={tool.image} alt={tool.name} width={44} height={44} className="size-full object-contain" sizes="44px" onError={(e) => { e.target.style.display = "none"; }} loading="lazy" decoding="async" />
            ) : tool.icon ? (
              <span className="material-symbols-outlined text-[24px]" style={{ color: tool.color }}>{tool.icon}</span>
            ) : (
              <span className="material-symbols-outlined text-[24px] text-text-muted">integration_instructions</span>
            )}
          </div>

          <div className="min-w-0 flex-1">
            <h3 className="truncate text-sm font-semibold text-text-main">{tool.name}</h3>
            {tool.description && (
              <p className="mt-0.5 line-clamp-2 text-xs leading-relaxed text-text-muted">{tool.description}</p>
            )}
          </div>
          <span className="material-symbols-outlined text-text-muted text-[18px] shrink-0 transition-transform duration-200 group-hover:translate-x-0.5">navigate_next</span>
        </div>

        <div className="mt-3 flex items-center gap-2">
          <span className={cn("inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] font-medium", s.cls)}>
            <span className={cn("size-1.5 rounded-full", s.dot)} />
            {s.label}
          </span>
          {showInstall ? (
            <button
              type="button"
              onClick={runInstall}
              disabled={installing}
              className={cn(
                "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium",
                "border-primary/30 bg-primary/10 text-primary hover:bg-primary/20",
                "disabled:opacity-60 disabled:cursor-not-allowed"
              )}
            >
              <span className="material-symbols-outlined text-[12px] leading-none">{installing ? "progress_activity" : "download"}</span>
              {installing ? "Installing..." : "Install"}
            </button>
          ) : (
            <span className="text-[10px] text-text-muted">Setup →</span>
          )}
          {installError && <span className="text-[10px] text-red-500 truncate">{installError}</span>}
        </div>
      </div>
    </Link>
  );
}
