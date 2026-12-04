"use client";

import { useState, useEffect } from "react";
import Modal from "./Modal";
import Button from "./Button";
import ChangelogModal from "./ChangelogModal";
import { GITHUB_CONFIG } from "@/shared/constants/config";

// Welcome sheet, M3 language, purple-only ramp: every surface is a tonal step
// mixed from --md-primary into the container ladder — no white cards, no grey
// neutrals, no strokes, no offset shadows. Elevation is the --elev ladder.
const tone = (pct, base = "var(--md-surface-container)") =>
  `color-mix(in srgb, var(--md-primary) ${pct}%, ${base})`;

export default function WelcomeModal() {
  const [isOpen, setIsOpen] = useState(false);
  const [changelogOpen, setChangelogOpen] = useState(false);

  useEffect(() => {
    if (localStorage.getItem("9router:welcomeNeverShow") === "true") {
      localStorage.removeItem("9router:welcomeNeverShow");
    }
    const justLoggedIn = sessionStorage.getItem("9router:justLoggedIn") === "true";

    if (!justLoggedIn) {
      setIsOpen(false);
    } else {
      sessionStorage.removeItem("9router:justLoggedIn");
      setIsOpen(true);
    }
  }, []);

  const handleClose = () => setIsOpen(false);

  if (!isOpen && !changelogOpen) return null;

  const capabilities = [
    {
      icon: "conversion_path",
      title: "One endpoint",
      body: "Every provider answers the same OpenAI-compatible API on /v1.",
    },
    {
      icon: "alt_route",
      title: "Routes & combos",
      body: "Pin a model to one connection, or chain fallbacks that fail over.",
    },
    {
      icon: "key",
      title: "Keys & limits",
      body: "Scoped keys per client, spend caps, instant revoke.",
    },
  ];

  const steps = [
    { n: "1", title: "Add a provider", body: "Providers → connect an account or key." },
    { n: "2", title: "Pick a route", body: "Set a default model or build a combo." },
    { n: "3", title: "Point a client", body: "Base URL + a key from Endpoint & Keys." },
  ];

  const providers = [
    "Anthropic",
    "OpenAI",
    "Gemini",
    "Vertex",
    "xAI",
    "DeepSeek",
    "Groq",
    "Mistral",
    "Cerebras",
    "OpenRouter",
    "Ollama",
  ];

  return (
    <>
      <Modal
        isOpen={isOpen}
        onClose={handleClose}
        title={null}
        closeOnOverlay={false}
        showTrafficLights={false}
        size="xl"
        footer={null}
        className="!max-h-[90vh] overflow-hidden !rounded-[28px] shadow-[var(--elev-3)]"
      >
        <div
          className="-mx-4 -mt-4 -mb-6 overflow-x-hidden sm:-mx-6 sm:-mt-6"
          style={{ backgroundColor: tone(4, "var(--md-surface-container-low)") }}
        >
          {/* Slim chrome row — close affordance only, no masthead card */}
          <div className="flex items-center justify-end px-3 pt-3">
            <button
              type="button"
              onClick={handleClose}
              aria-label="Close welcome"
              className="chrome-focus flex size-9 items-center justify-center rounded-full text-[var(--md-on-surface)]/70 transition-colors hover:bg-black/5 hover:text-[var(--md-on-surface)]"
            >
              <span className="material-symbols-outlined text-[18px] leading-none">close</span>
            </button>
          </div>

          <div className="px-5 pb-6 pt-2 sm:px-7">
            {/* Capability tiles */}
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              {capabilities.map((item) => (
                <div
                  key={item.title}
                  className="flex flex-col rounded-[16px] p-3.5 shadow-[var(--elev-1)]"
                  style={{ backgroundColor: tone(7) }}
                >
                  <span className="flex size-9 items-center justify-center rounded-full bg-[var(--md-primary-container)] text-[var(--md-on-primary-container)]">
                    <span className="material-symbols-outlined text-[19px] leading-none">{item.icon}</span>
                  </span>
                  <p className="mt-2.5 text-[13px] font-semibold leading-tight text-[var(--md-on-surface)]">
                    {item.title}
                  </p>
                  <p className="mt-1 text-[11.5px] leading-[1.45] text-[var(--md-on-surface-variant)]">
                    {item.body}
                  </p>
                </div>
              ))}
            </div>

            {/* First moves */}
            <p className="mt-5 font-mono text-[10px] font-semibold uppercase tracking-[0.16em] text-[var(--md-primary)]">
              First three moves
            </p>
            <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-3">
              {steps.map((step) => (
                <div
                  key={step.n}
                  className="rounded-[16px] px-3.5 py-3"
                  style={{ backgroundColor: tone(13) }}
                >
                  <span
                    className="flex size-6 items-center justify-center rounded-full font-mono text-[11px] font-semibold leading-none text-[var(--md-on-primary-container)]"
                    style={{ backgroundColor: tone(26, "var(--md-surface-container-highest)") }}
                  >
                    {step.n}
                  </span>
                  <p className="mt-2 text-[12.5px] font-semibold leading-tight text-[var(--md-on-surface)]">
                    {step.title}
                  </p>
                  <p className="mt-0.5 text-[11px] leading-[1.4] text-[var(--md-on-surface-variant)]">
                    {step.body}
                  </p>
                </div>
              ))}
            </div>

            {/* Provider chips */}
            <div className="mt-5 flex flex-wrap gap-1.5">
              {providers.map((provider) => (
                <span
                  key={provider}
                  className="rounded-full px-2.5 py-1 font-mono text-[10px] font-semibold leading-none tracking-[0.02em] text-[var(--md-on-surface-variant)]"
                  style={{ backgroundColor: tone(9) }}
                >
                  {provider}
                </span>
              ))}
              <span
                className="rounded-full px-2.5 py-1 font-mono text-[10px] font-semibold leading-none text-[var(--md-on-surface-variant)]"
                style={{ backgroundColor: tone(9) }}
              >
                + more
              </span>
            </div>

            {/* Actions */}
            <div className="mt-5 grid grid-cols-1 gap-2 sm:grid-cols-[1.4fr_1fr]">
              <Button variant="primary" fullWidth className="!rounded-full whitespace-nowrap" onClick={handleClose}>
                Open dashboard
              </Button>
              <Button
                variant="secondary"
                fullWidth
                className="!rounded-full whitespace-nowrap"
                onClick={() => {
                  setIsOpen(false);
                  setChangelogOpen(true);
                }}
              >
                What changed
              </Button>
            </div>

            <div className="mt-3.5 flex items-center justify-between gap-3">
              <span className="font-mono text-[9px] font-semibold uppercase tracking-[0.12em] text-[var(--md-on-surface-variant)]/70">
                MIT · no telemetry
              </span>
              <a
                href={GITHUB_CONFIG.repoUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="flex w-fit items-center gap-1.5 rounded-full px-2 py-1 font-mono text-[10px] font-semibold uppercase tracking-[0.1em] text-[var(--md-primary)] transition-opacity hover:opacity-75"
              >
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
                </svg>
                Star on GitHub
              </a>
            </div>
          </div>
        </div>
      </Modal>
      <ChangelogModal isOpen={changelogOpen} onClose={() => setChangelogOpen(false)} />
    </>
  );
}
