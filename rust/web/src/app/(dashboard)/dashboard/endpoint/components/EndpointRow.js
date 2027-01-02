"use client";

import { Input } from "@/shared/components";

/** Reusable endpoint row component */
export default function EndpointRow({ label, url, copyId, copied, onCopy, badge, actions }) {
  return (
    <div className="flex items-center gap-2">
      <span className={`flex h-9 shrink-0 items-center text-xs font-mono min-w-[88px] ${
          (badge === "CF" || badge === "TS") ? "text-primary" : "text-text-muted"
        }`}>{label}</span>
      <Input value={url} readOnly aria-label={`${label} endpoint URL`} className="flex-1 font-mono text-sm" inputClassName="h-9 py-0" />
      <button
        type="button"
        onClick={() => onCopy(url, copyId)}
        aria-label={`Copy ${label} endpoint URL`}
        className="flex size-9 shrink-0 items-center justify-center rounded-lg text-text-muted transition-colors hover:bg-black/5 hover:text-primary dark:hover:bg-white/5"
      >
        <span aria-hidden="true" className="material-symbols-outlined text-[18px]">{copied === copyId ? "check" : "content_copy"}</span>
      </button>
      {actions}
    </div>
  );
}
