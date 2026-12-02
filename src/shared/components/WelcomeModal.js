"use client";

import { useState, useEffect } from "react";
import Modal from "./Modal";
import Button from "./Button";
import ChangelogModal from "./ChangelogModal";
import { APP_CONFIG, GITHUB_CONFIG } from "@/shared/constants/config";

// Post-login orientation follows the actual work in 9Router: build routes, then
// review what happened. The changelog stays a sibling so its dialog never stacks.
//
// Layout note: this is a document, not a hero card. A printed masthead bleeds to
// the panel edges, then the body scrolls through labelled sections (what the
// gateway does, the first three moves, and the fine print). The panel caps its
// own height so the scroll is real on a desktop and not only on a phone.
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

  const handleClose = () => {
    setIsOpen(false);
  };

  if (!isOpen && !changelogOpen) return null;

  // Numbered rows, not tiles: five short statements read faster as a list, and
  // the index doubles as the visual rhythm the tiles were carrying before.
  const capabilities = [
    {
      id: "01",
      title: "One endpoint",
      body: "Every provider speaks the same OpenAI-compatible API on /v1, so adding a model is a config change instead of a client rewrite.",
    },
    {
      id: "02",
      title: "Routes and combos",
      body: "Pin a request to one connection, or stack a fallback chain that moves to the next provider the moment one fails.",
    },
    {
      id: "03",
      title: "Keys and limits",
      body: "Issue a scoped API key per client, cap what it may spend, and revoke it without touching provider credentials.",
    },
    {
      id: "04",
      title: "Usage and logs",
      body: "Requests, tokens, cost and errors land in one place, so the invoice and the failing call share a timeline.",
    },
    {
      id: "05",
      title: "Self-hosted",
      body: "Runs on your machine or server. Settings, keys and history stay in the local data directory, with no hosted account.",
    },
  ];

  const steps = [
    {
      id: "1",
      title: "Add a provider",
      body: "Open Providers and connect at least one account or API key.",
    },
    {
      id: "2",
      title: "Pick a route",
      body: "Set a default model, or build a combo so a dead provider is skipped.",
    },
    {
      id: "3",
      title: "Point a client",
      body: "Use this gateway as the base URL and an API key from the Keys page.",
    },
  ];

  const fineprint = [
    "This dashboard asks for the password set at install. API keys are for clients, not for signing in here.",
    "Updates are checked against the repository and announced on the dashboard; nothing installs itself.",
    "No telemetry and no hosted account: the gateway only talks to the providers you configured.",
  ];

  // Families, not every registry entry: the point is to show breadth without
  // turning the dialog into a provider catalogue that goes stale on each release.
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
    "Together",
    "OpenRouter",
    "Kimi",
    "GLM",
    "MiniMax",
    "Bedrock",
    "Ollama",
  ];

  const troubleshooting = [
    {
      q: "The client gets 401 from the gateway.",
      a: "That is the key, not the provider. Issue a fresh one on Endpoint & Keys and send it as a Bearer token; a revoked key fails exactly the same way.",
    },
    {
      q: "A provider works alone but fails inside a route.",
      a: "Check the order of the combo and the model id each hop expects. Every failed hop is written to Activity Logs with the upstream status.",
    },
    {
      q: "Usage numbers look stale.",
      a: "Rows are written when a request finishes, and the screens read the range filter first. Widen the range before assuming a request was lost.",
    },
  ];

  return (
    <>
      <Modal
        isOpen={isOpen}
        onClose={handleClose}
        title="Getting started"
        closeOnOverlay={false}
        showTrafficLights={false}
        size="full"
        footer={null}
        className="!max-h-[86vh] !border-2 !border-text-main !rounded-[3px] !shadow-[9px_9px_0_var(--neo-ink)]"
        headerClassName="!border-b-2 !border-text-main !bg-[var(--md-surface-container-lowest)] !py-2 !px-3 sm:!px-4"
        headerActions={
          <button
            type="button"
            onClick={handleClose}
            aria-label="Close welcome"
            className="chrome-focus hidden size-6 items-center justify-center rounded-[2px] border-2 border-text-main bg-white text-text-main shadow-[2px_2px_0_var(--neo-ink)] transition-colors hover:bg-[var(--md-warning-container)] md:flex"
          >
            <span className="material-symbols-outlined text-[14px] font-bold leading-none">close</span>
          </button>
        }
      >
        <div className="-mx-4 -mt-4 -mb-6 overflow-x-hidden sm:-mx-6 sm:-mt-6">
          {/* Masthead: brand block on lilac, with the version struck on like a
              stamp. It bleeds to the panel edge so the body below can scroll
              underneath it without the header repeating itself. */}
          <div className="sticky top-0 z-10 flex items-center gap-3 border-b-2 border-text-main bg-[var(--md-primary-container)] px-4 py-3 sm:px-5">
            <div className="flex size-12 shrink-0 items-center justify-center sm:size-14">
              <img
                src="/providers/v11/9router-logo.png"
                alt="9Router logo"
                width={44}
                height={44}
                className="size-9 object-contain sm:size-10"
              />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="font-mono text-[11px] font-black uppercase tracking-[0.18em] text-text-main">
                  9Router
                </span>
                <span className="rounded-[2px] border-2 border-text-main bg-[var(--md-surface-container-lowest)] px-1.5 py-0.5 font-mono text-[9px] font-black leading-none tracking-[0.1em] text-text-main">
                  v{APP_CONFIG.release}
                </span>
                <span className="rounded-[2px] border border-text-main/70 bg-[var(--md-surface-container-lowest)]/60 px-1.5 py-0.5 font-mono text-[9px] font-black uppercase leading-none tracking-[0.1em] text-[var(--md-on-surface-variant)]">
                  Gateway
                </span>
              </div>
              <p className="mt-1 text-[12px] font-semibold leading-[1.4] text-[#3c382f]">
                Local gateway for every model you pay for.
              </p>
            </div>
            <span className="hidden shrink-0 -rotate-2 border-2 border-text-main bg-[var(--md-surface-container-lowest)] px-2 py-1 font-mono text-[9px] font-black uppercase leading-none tracking-[0.14em] text-text-main sm:block">
              Self-hosted
            </span>
          </div>

          <div className="px-4 py-4 sm:px-5">
            {/* Intro: two sentences, no product pitch, because the masthead
                already said what this is. */}
            <h2 className="text-[19px] font-black leading-[1.2] tracking-[-0.01em] text-text-main sm:text-[21px]">
              One gateway between your clients and every model.
            </h2>
            <p className="mt-1.5 text-[12.5px] font-medium leading-[1.55] text-[var(--md-on-surface-variant)]">
              Point an OpenAI-compatible client at this gateway, register each provider once, and let
              routing, retries and spend limits live here instead of inside your application code.
            </p>

            <SectionLabel className="mt-5">What it does</SectionLabel>
            <div className="mt-2 grid gap-2">
              {capabilities.map((item) => (
                <div
                  key={item.id}
                  className="flex gap-2.5 border-2 border-text-main bg-[var(--md-surface-container-lowest)] p-2.5 shadow-[2px_2px_0_var(--neo-ink)] transition-colors hover:bg-[#fff1bf]"
                >
                  <span className="mt-px flex size-7 shrink-0 items-center justify-center rounded-[2px] border-2 border-text-main bg-[var(--md-warning-container)] font-mono text-[11px] font-black leading-none text-text-main">
                    {item.id}
                  </span>
                  <div className="min-w-0">
                    <p className="text-[12.5px] font-black leading-tight text-text-main">{item.title}</p>
                    <p className="mt-1 text-[12px] font-medium leading-[1.45] text-[var(--md-on-surface-variant)]">{item.body}</p>
                  </div>
                </div>
              ))}
            </div>

            <SectionLabel className="mt-5">First three moves</SectionLabel>
            <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-3">
              {steps.map((step) => (
                <div
                  key={step.id}
                  className="flex flex-col border-2 border-text-main bg-[var(--md-surface-container-lowest)] p-2.5 shadow-[2px_2px_0_var(--neo-ink)]"
                >
                  <span className="flex size-6 items-center justify-center rounded-[2px] border-2 border-text-main bg-[var(--md-warning-container)] font-mono text-[10px] font-black leading-none text-text-main">
                    {step.id}
                  </span>
                  <p className="mt-1.5 text-[12px] font-black leading-tight text-text-main">{step.title}</p>
                  <p className="mt-1 text-[11.5px] font-medium leading-[1.4] text-[var(--md-on-surface-variant)]">{step.body}</p>
                </div>
              ))}
            </div>

            <SectionLabel className="mt-5">Good to know</SectionLabel>
            <ul className="mt-2 space-y-1.5 border-2 border-text-main bg-[#fff1bf]/60 p-3 shadow-[3px_3px_0_var(--neo-ink)]">
              {fineprint.map((line) => (
                <li key={line} className="flex gap-2 text-[11.5px] font-medium leading-[1.45] text-[var(--md-on-surface-variant)]">
                  <span aria-hidden="true" className="mt-[7px] size-1.5 shrink-0 border border-text-main bg-[var(--md-warning-container)]" />
                  <span className="min-w-0">{line}</span>
                </li>
              ))}
            </ul>

            <SectionLabel className="mt-5">Providers it can route</SectionLabel>
            <p className="mt-1.5 text-[12px] font-medium leading-[1.5] text-[var(--md-on-surface-variant)]">
              Connect as many as you need. A request names a model, and routing decides which
              connection answers it.
            </p>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {providers.map((provider) => (
                <span
                  key={provider}
                  className="border-2 border-text-main bg-[var(--md-surface-container-lowest)] px-1.5 py-1 font-mono text-[10px] font-black uppercase leading-none tracking-[0.04em] text-[var(--md-on-surface-variant)] shadow-[1px_1px_0_var(--neo-ink)]"
                >
                  {provider}
                </span>
              ))}
            </div>

            <SectionLabel className="mt-5">If something looks wrong</SectionLabel>
            <div className="mt-2 grid gap-1.5">
              {troubleshooting.map((item) => (
                <div key={item.q} className="border-2 border-text-main bg-[var(--md-surface-container-lowest)] p-2.5">
                  <p className="text-[12px] font-black leading-tight text-text-main">{item.q}</p>
                  <p className="mt-1 text-[11.5px] font-medium leading-[1.45] text-[var(--md-on-surface-variant)]">{item.a}</p>
                </div>
              ))}
            </div>

            {/* Actions stay last: the read is the point of this dialog, and the
                two buttons only close it once the scroll has been offered. */}
            <div className="mt-4 grid grid-cols-1 gap-2 sm:grid-cols-2">
              <Button variant="primary" fullWidth className="rounded-[2px] whitespace-nowrap" onClick={handleClose}>
                Open dashboard
              </Button>
              <Button
                variant="outline"
                fullWidth
                className="rounded-[2px] whitespace-nowrap"
                onClick={() => {
                  setIsOpen(false);
                  setChangelogOpen(true);
                }}
              >
                Read changelog
              </Button>
            </div>

            <div className="mt-2.5 flex items-center justify-between gap-3 border-t-2 border-dashed border-[var(--md-on-surface-variant)]/25 pt-2.5">
              <span className="font-mono text-[9px] font-black uppercase tracking-[0.14em] text-[var(--md-on-surface-variant)]">
                MIT licensed
              </span>
              <a
                href={GITHUB_CONFIG.repoUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="flex w-fit items-center gap-1.5 px-1 py-0.5 font-mono text-[10px] font-black uppercase tracking-[0.12em] text-[var(--md-on-surface-variant)] underline decoration-2 underline-offset-2 transition-colors hover:bg-[#fff1bf] hover:text-text-main"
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

// Section marker: a short ink bar plus the mono label, which is how the rest of
// the dashboard labels a block without giving it a header row of its own.
function SectionLabel({ children, className = "" }) {
  return (
    <div className={`flex items-center gap-2 ${className}`}>
      <span aria-hidden="true" className="h-[3px] w-5 bg-text-main" />
      <span className="font-mono text-[10px] font-black uppercase tracking-[0.18em] text-[var(--md-on-surface-variant)]">
        {children}
      </span>
    </div>
  );
}
