"use client";

import { useState } from "react";
import PropTypes from "prop-types";
import { getCookieGuide } from "@/shared/constants/cookieGuide";
import { WEB_LOGIN_PROVIDERS } from "../components/WebLoginButton";

const KIND_LABEL = {
  cookie: "one cookie pair",
  value: "value only",
  header: "full Cookie header",
  storage: "Local Storage token",
};

/**
 * "Which cookie, in what shape" panel for the connect modal. Rendered for every
 * cookie-auth provider, so nobody has to guess whether to paste `sessionKey=…`
 * or the raw value, or which cookie names matter. Collapsible, because on the
 * second connection the answer is already known.
 */
export default function CookieGuideCard({ providerId, website }) {
  const guide = getCookieGuide(providerId);
  const [open, setOpen] = useState(true);
  const [copied, setCopied] = useState(false);

  const template =
    guide.kind === "header"
      ? (guide.names || []).map((n) => `${n}=<value>`).join("; ") || "a=1; b=2; …"
      : guide.kind === "cookie"
        ? `${guide.names?.[0] || "name"}=<value>`
        : "<value>";

  const canAutoCapture = WEB_LOGIN_PROVIDERS.has(providerId);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(template);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      /* clipboard blocked — the template is on screen anyway */
    }
  };

  return (
    <div className="rounded-[var(--r-card)] border-2 border-border bg-surface-2/40 p-3" data-cookie-guide={providerId}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 text-left"
      >
        <span className="material-symbols-outlined text-[18px] leading-none text-primary">help</span>
        <span className="text-xs font-bold uppercase tracking-wide text-text-main">Cookie format</span>
        <span className="rounded-[var(--r-chip)] border border-border px-1.5 py-0.5 text-[10px] text-text-muted">
          {KIND_LABEL[guide.kind]}
        </span>
        <span className="material-symbols-outlined ml-auto text-[18px] leading-none text-text-muted">
          {open ? "expand_less" : "expand_more"}
        </span>
      </button>

      {open && (
        <div className="mt-2 flex flex-col gap-2">
          {guide.names?.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] text-text-muted">Cookie/keys needed:</span>
              {guide.names.map((n) => (
                <code key={n} className="rounded border border-primary/30 bg-primary/10 px-1.5 py-0.5 text-[11px] text-primary">
                  {n}
                </code>
              ))}
              {guide.optional?.length > 0 && (
                <span className="text-[11px] text-text-muted">optional: {guide.optional.join(", ")}</span>
              )}
            </div>
          )}

          <ol className="ml-4 list-decimal text-[11px] leading-relaxed text-text-muted">
            {guide.steps.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>

          <div className="flex items-center gap-2">
            <code className="flex-1 truncate rounded border border-border bg-sidebar px-2 py-1 font-mono text-[11px] text-text-main">
              {template}
            </code>
            <button
              type="button"
              onClick={copy}
              className="flex h-8 items-center gap-1 rounded-lg border border-border px-2 text-[11px] text-text-muted transition-colors hover:bg-surface-2 hover:text-primary"
            >
              <span className="material-symbols-outlined text-[14px] leading-none">{copied ? "check" : "content_copy"}</span>
              {copied ? "Copied" : "Copy"}
            </button>
          </div>

          {guide.notes?.length > 0 && (
            <ul className="flex flex-col gap-1 text-[11px] leading-snug text-text-muted">
              {guide.notes.map((n) => (
                <li key={n} className="flex gap-1.5">
                  <span className="material-symbols-outlined text-[13px] leading-none text-yellow-500">info</span>
                  <span>{n}</span>
                </li>
              ))}
            </ul>
          )}

          <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-text-muted">
            <span className="material-symbols-outlined text-[14px] leading-none text-green-500">auto_awesome</span>
            {canAutoCapture
              ? "Or skip the copy-paste: “Login via Browser” on this page captures these cookies automatically."
              : "No auto-login for this provider — paste the value manually."}
          </div>
        </div>
      )}
    </div>
  );
}

CookieGuideCard.propTypes = {
  providerId: PropTypes.string.isRequired,
  website: PropTypes.string,
};
