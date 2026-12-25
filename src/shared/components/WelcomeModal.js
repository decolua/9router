"use client";

import { useState, useEffect } from "react";
import Modal from "./Modal";
import ChangelogModal from "./ChangelogModal";
import { GITHUB_CONFIG } from "@/shared/constants/appConfig";

// Welcome sheet, fully self-contained styling: one solid rounded card, a calm
// gradient header and a plain ledger body. Inline styles are deliberate, the
// card must never pick up dashboard card textures or bg utilities again.
const S = {
  root: {
    background: "transparent",
    backgroundColor: "transparent",
    color: "var(--color-text-main)",
    display: "flex",
    flexDirection: "column",
  },
  header: {
    position: "relative",
    padding: "30px 28px 24px",
    background: "transparent",
    borderBottom: "2px solid var(--neo-ink)",
  },
  kicker: {
    margin: 0,
    fontSize: 10,
    fontWeight: 700,
    letterSpacing: "0.18em",
    color: "var(--color-text-subtle)",
  },
  title: {
    margin: "8px 0 0",
    fontSize: 26,
    lineHeight: 1.2,
    fontWeight: 700,
    color: "var(--color-text-main)",
  },
  sub: {
    margin: "10px 0 0",
    fontSize: 13,
    lineHeight: 1.6,
    color: "var(--color-text-muted)",
    maxWidth: 420,
  },
  close: {
    position: "absolute",
    top: 14,
    right: 14,
    width: 32,
    height: 32,
    display: "grid",
    placeItems: "center",
    borderRadius: 999,
    border: 0,
    background: "var(--neo-white)",
    border: "2px solid var(--neo-ink)",
    color: "var(--neo-ink)",
    boxShadow: "2px 2px 0 var(--neo-ink)",
    cursor: "pointer",
  },
  body: {
    padding: "22px 28px 26px",
    display: "flex",
    flexDirection: "column",
    gap: 20,
  },
  sectionLabel: {
    margin: "0 0 8px",
    fontSize: 10,
    fontWeight: 700,
    letterSpacing: "0.14em",
    textTransform: "uppercase",
    color: "var(--neo-muted)",
  },
  stepRow: {
    display: "flex",
    gap: 12,
    padding: "10px 0",
    borderBottom: "1px solid rgba(18,18,18,0.16)",
  },
  stepBadge: {
    width: 28,
    height: 28,
    flex: "0 0 28px",
    display: "grid",
    placeItems: "center",
    borderRadius: 999,
    background: "var(--neo-coral)",
    border: "2px solid var(--neo-ink)",
    color: "var(--neo-ink)",
    fontSize: 11,
    fontWeight: 700,
    fontVariantNumeric: "tabular-nums",
  },
  stepTitle: { margin: 0, fontSize: 13, fontWeight: 700, color: "var(--neo-ink)" },
  stepBody: { margin: "2px 0 0", fontSize: 12, color: "var(--neo-muted)", lineHeight: 1.5 },
  chipRow: { display: "flex", flexWrap: "wrap", gap: 6 },
  trait: {
    display: "inline-flex",
    alignItems: "center",
    gap: 5,
    padding: "5px 10px",
    borderRadius: 999,
    background: "var(--neo-white)",
    border: "1.5px solid var(--neo-ink)",
    color: "var(--neo-ink)",
    fontSize: 11,
    fontWeight: 600,
  },
  provider: {
    padding: "4px 9px",
    borderRadius: 999,
    background: "var(--neo-wash)",
    border: "1.5px solid var(--neo-ink)",
    color: "var(--neo-ink)",
    fontSize: 11,
  },
  actions: { display: "flex", flexDirection: "column", gap: 8, marginTop: 2 },
  primary: {
    height: 44,
    borderRadius: 12,
    background: "var(--neo-coral)",
    border: "2px solid var(--neo-ink)",
    color: "var(--neo-ink)",
    boxShadow: "3px 3px 0 var(--neo-ink)",
    fontSize: 13,
    fontWeight: 700,
    cursor: "pointer",
  },
  secondary: {
    height: 42,
    borderRadius: 12,
    background: "var(--neo-white)",
    border: "2px solid var(--neo-ink)",
    color: "var(--neo-ink)",
    boxShadow: "3px 3px 0 var(--neo-ink)",
    fontSize: 13,
    fontWeight: 600,
    cursor: "pointer",
  },
  ghost: {
    height: 40,
    borderRadius: 12,
    border: "2px solid var(--neo-ink)",
    background: "var(--neo-white)",
    color: "var(--neo-ink)",
    fontSize: 12,
    fontWeight: 600,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    textDecoration: "none",
    cursor: "pointer",
  },
};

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

  const steps = [
    { n: "01", title: "Connect a provider", body: "Providers → account or API key." },
    { n: "02", title: "Choose a route", body: "A default model, or a combo with fallbacks." },
    { n: "03", title: "Point your client", body: "Base URL and key from Endpoint & Keys." },
  ];

  const traits = [
    { icon: "bolt", label: "OpenAI-compatible" },
    { icon: "shield", label: "Keys & spend caps" },
    { icon: "call_split", label: "Auto failover" },
  ];

  const providers = [
    "Anthropic", "OpenAI", "Gemini", "Vertex", "xAI", "DeepSeek",
    "Groq", "Mistral", "Cerebras", "OpenRouter", "Ollama",
  ];

  return (
    <>
      <Modal
        isOpen={isOpen}
        onClose={handleClose}
        title={null}
        hideHeader
        closeOnOverlay={false}
        size="xl"
        footer={null}
        className="wel-modal"
      >
        <div className="wel">
          <header className="wel-head">
            <div className="wel-head-copy">
              <p className="wel-kicker">Welcome to 9Router</p>
              <h1 className="wel-title">Every model. One front door.</h1>
              <p className="wel-sub">
                Your keys stay yours. Clients talk to a single OpenAI-compatible URL and the
                router picks the connection that still answers.
              </p>
            </div>
            <button type="button" onClick={handleClose} aria-label="Close welcome" title="Close" className="wel-close">
              <span className="material-symbols-outlined">close</span>
            </button>
          </header>

          <div className="wel-body">
            <section className="wel-steps" aria-label="Getting started">
              <p className="wel-label">Getting started</p>
              <ol>
                {steps.map((step) => (
                  <li key={step.n}>
                    <span className="wel-step-n">{step.n}</span>
                    <div>
                      <strong>{step.title}</strong>
                      <p>{step.body}</p>
                    </div>
                  </li>
                ))}
              </ol>
            </section>

            <section className="wel-side" aria-label="Built in">
              <p className="wel-label">Built in</p>
              <div className="wel-chips">
                {traits.map((t) => (
                  <span key={t.label} className="wel-chip">
                    <span className="material-symbols-outlined">{t.icon}</span>
                    {t.label}
                  </span>
                ))}
              </div>
              <p className="wel-label">Providers ready</p>
              <div className="wel-chips">
                {providers.map((pv) => (
                  <span key={pv} className="wel-chip wel-chip-plain">{pv}</span>
                ))}
                <span className="wel-chip wel-chip-plain">+ more</span>
              </div>
            </section>
          </div>

          <footer className="wel-foot">
            <button type="button" className="wel-btn wel-btn-primary" onClick={handleClose}>
              Open the dashboard
            </button>
            <button
              type="button"
              className="wel-btn"
              onClick={() => {
                setIsOpen(false);
                setChangelogOpen(true);
              }}
            >
              What changed
            </button>
            <a className="wel-btn" href={GITHUB_CONFIG.repoUrl} target="_blank" rel="noopener noreferrer">
              GitHub
              <span className="material-symbols-outlined">open_in_new</span>
            </a>
          </footer>
        </div>
      </Modal>
      <ChangelogModal isOpen={changelogOpen} onClose={() => setChangelogOpen(false)} />
    </>
  );
}
