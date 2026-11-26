"use client";

import { useState, useEffect } from "react";
import Modal from "./Modal";
import Button from "./Button";
import ChangelogModal from "./ChangelogModal";
import { APP_CONFIG, GITHUB_CONFIG } from "@/shared/constants/config";

// Post-login orientation follows the actual work in 9Router: build routes, then
// review what happened. The changelog stays a sibling so its dialog never stacks.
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

  const workAreas = [
    {
      icon: "route",
      label: "BUILD",
      description: "Connect providers and pick how each request reaches a model.",
    },
    {
      icon: "monitoring",
      label: "REVIEW",
      description: "Check usage, inspect logs, and follow request errors.",
    },
  ];

  return (
    <>
      <Modal
        isOpen={isOpen}
        onClose={handleClose}
        title="Welcome to 9Router"
        closeOnOverlay={false}
        showTrafficLights={false}
        size="lg"
        footer={null}
        className="!border-2 !border-text-main !rounded-[3px] !shadow-[8px_8px_0_var(--neo-ink)]"
        headerClassName="!border-b-2 !border-text-main !bg-[#fffdf8] !py-2.5 !px-4 sm:!px-6"
        headerActions={
          <button
            type="button"
            onClick={handleClose}
            aria-label="Close welcome"
            className="chrome-focus hidden size-6 items-center justify-center rounded-[2px] border-2 border-text-main bg-white text-text-main shadow-[2px_2px_0_var(--neo-ink)] transition-colors hover:bg-[#ffd45c] md:flex"
          >
            <span className="material-symbols-outlined text-[14px] font-bold leading-none">close</span>
          </button>
        }
      >
        {/* Hero: one plate, no second heading. The mark sits level with the
            headline and the version reads as metadata, not as a button. */}
        <section className="border-2 border-text-main bg-[#ffd45c] p-4 shadow-[4px_4px_0_var(--neo-ink)]">
          <div className="flex items-start gap-4">
            <div className="min-w-0 flex-1">
              <h2 className="text-[19px] font-black leading-[1.2] tracking-tight text-text-main sm:text-[21px]">
                Choose a route for every request.
              </h2>
              <p className="mt-1.5 text-[12.5px] font-semibold leading-snug text-[#514c43]">
                Connect provider access, decide where requests should go, and review what happened from
                the same dashboard.
              </p>
            </div>
            <div className="hidden shrink-0 flex-col items-center sm:flex">
              <div className="flex size-12 items-center justify-center rounded-[2px] border-2 border-text-main bg-[#fffdf8] shadow-[3px_3px_0_var(--neo-ink)]">
                <img
                  src="/providers/9router-logo.png"
                  alt=""
                  width={34}
                  height={34}
                  className="size-[34px] object-contain"
                />
              </div>
              <span className="mt-1 font-mono text-[9px] font-black uppercase tracking-[0.1em] text-[#514c43]">
                v{APP_CONFIG.version}
              </span>
            </div>
          </div>
        </section>

        {/* Two equal tiles read as a map of the product; a thin divider list
            only read as body copy. Both stretch to the tallest copy. */}
        <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
          {workAreas.map((area) => (
            <div
              key={area.label}
              className="flex h-full flex-col border-2 border-text-main bg-[#fffdf8] p-3 shadow-[2px_2px_0_var(--neo-ink)]"
            >
              <div className="flex items-center gap-2">
                <span className="material-symbols-outlined text-[16px] leading-none text-text-main">
                  {area.icon}
                </span>
                <span className="font-mono text-[10px] font-black uppercase tracking-[0.14em] text-[#514c43]">
                  {area.label}
                </span>
              </div>
              <p className="mt-1 flex-1 text-[12.5px] font-semibold leading-snug text-[#514c43]">
                {area.description}
              </p>
            </div>
          ))}
        </div>

        <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
          <Button variant="primary" fullWidth className="w-full whitespace-nowrap" onClick={handleClose}>
            Open dashboard
          </Button>
          <Button
            variant="outline"
            fullWidth
            className="w-full whitespace-nowrap"
            onClick={() => {
              setIsOpen(false);
              setChangelogOpen(true);
            }}
          >
            Read changelog
          </Button>
        </div>

        {/* Tertiary: stays a text link so it cannot outrank the two real actions. */}
        <a
          href={GITHUB_CONFIG.repoUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="mx-auto mt-2.5 flex w-fit items-center justify-center gap-1.5 px-2 py-1 font-mono text-[10px] font-black uppercase tracking-[0.12em] text-[#514c43] underline decoration-2 underline-offset-2 transition-colors hover:bg-[#fff1bf] hover:text-text-main"
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
          </svg>
          Star on GitHub
        </a>
      </Modal>
      <ChangelogModal isOpen={changelogOpen} onClose={() => setChangelogOpen(false)} />
    </>
  );
}
