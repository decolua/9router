"use client";
import { useEffect, useState } from "react";
import ProviderIcon from "@/shared/components/ProviderIcon";

const CLI_TOOLS = [
  { id: "claude", name: "Claude Code", image: "/providers/v10/claude.png" },
  { id: "codex", name: "OpenAI Codex", image: "/providers/v10/codex.png" },
  { id: "cline", name: "Cline", image: "/providers/v10/cline.png" },
  { id: "cursor", name: "Cursor", image: "/providers/v10/cursor.png" },
];

const PROVIDERS = [
  { id: "openai", name: "OpenAI", tone: "bg-[var(--md-secondary-container)]" },
  { id: "anthropic", name: "Anthropic", tone: "bg-[var(--md-primary)]" },
  { id: "gemini", name: "Gemini", tone: "bg-[var(--md-info-container)]" },
  { id: "github", name: "GitHub Copilot", tone: "bg-[var(--md-primary-container)]" },
];

export default function FlowAnimation() {
  const [activeFlow, setActiveFlow] = useState(0);

  useEffect(() => {
    const interval = setInterval(() => {
      setActiveFlow((prev) => (prev + 1) % PROVIDERS.length);
    }, 2000);
    return () => clearInterval(interval);
  }, []);

  return (
    <div className="mt-10 w-full max-w-4xl">
      <div className="relative hidden h-[360px] items-center justify-center md:flex animate-[float_6s_ease-in-out_infinite]">
        <div className="absolute left-0 top-1/2 z-20 flex -translate-y-1/2 flex-col gap-5">
          {CLI_TOOLS.map((tool, index) => (
            <div key={tool.id} className="flex items-center gap-3">
              <div className={`flex size-14 items-center justify-center overflow-hidden border-2 border-[var(--neo-ink)] p-2 shadow-[3px_3px_0_var(--neo-ink)] ${index % 2 ? "bg-[#d9f2f4]" : "bg-[var(--md-surface-container-lowest)]"}`}>
                <ProviderIcon
                  src={tool.image}
                  alt={tool.name}
                  size={40}
                  className="max-h-[40px] max-w-[40px] object-contain"
                  fallbackText={tool.name.slice(0, 2).toUpperCase()}
                />
              </div>
              <span className="border-2 border-[var(--neo-ink)] bg-[var(--md-surface-container-lowest)] px-2 py-1 text-xs font-bold text-[var(--neo-ink)] shadow-[2px_2px_0_var(--neo-ink)]">{tool.name}</span>
            </div>
          ))}
        </div>

        <svg className="pointer-events-none absolute inset-0 z-10 h-full w-full" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
          <path d="M 190 55 C 300 70, 300 180, 410 180" fill="none" stroke="var(--neo-ink)" strokeDasharray="7 6" strokeWidth="2" />
          <path d="M 190 130 C 300 140, 300 180, 410 180" fill="none" stroke="var(--neo-ink)" strokeDasharray="7 6" strokeWidth="2" />
          <path d="M 190 220 C 300 210, 300 180, 410 180" fill="none" stroke="var(--neo-ink)" strokeDasharray="7 6" strokeWidth="2" />
          <path d="M 190 300 C 300 280, 300 180, 410 180" fill="none" stroke="var(--neo-ink)" strokeDasharray="7 6" strokeWidth="2" />
          <path d="M 515 180 C 610 180, 610 55, 740 55" fill="none" stroke={activeFlow === 0 ? "var(--md-primary)" : "var(--neo-ink)"} strokeWidth={activeFlow === 0 ? "4" : "2"} />
          <path d="M 515 180 C 610 180, 610 130, 740 130" fill="none" stroke={activeFlow === 1 ? "var(--md-primary)" : "var(--neo-ink)"} strokeWidth={activeFlow === 1 ? "4" : "2"} />
          <path d="M 515 180 C 610 180, 610 230, 740 230" fill="none" stroke={activeFlow === 2 ? "var(--md-primary)" : "var(--neo-ink)"} strokeWidth={activeFlow === 2 ? "4" : "2"} />
          <path d="M 515 180 C 610 180, 610 300, 740 300" fill="none" stroke={activeFlow === 3 ? "var(--md-primary)" : "var(--neo-ink)"} strokeWidth={activeFlow === 3 ? "4" : "2"} />
        </svg>

        <div className="relative z-20 flex size-32 flex-col items-center justify-center gap-1 border-2 border-[var(--neo-ink)] bg-[var(--md-warning-container)] text-[var(--neo-ink)] shadow-[6px_6px_0_var(--neo-ink)]">
          <span className="material-symbols-outlined text-4xl">route</span>
          <span className="text-xs font-black tracking-widest uppercase">9Router</span>
        </div>

        <div className="absolute right-0 top-0 bottom-0 z-20 flex flex-col justify-between py-5">
          {PROVIDERS.map((provider, index) => (
            <div
              key={provider.id}
              className={`min-w-[140px] border-2 border-[var(--neo-ink)] px-4 py-2 text-center text-xs font-black text-[var(--neo-ink)] shadow-[3px_3px_0_var(--neo-ink)] transition-transform ${provider.tone} ${activeFlow === index ? "-translate-x-1 -translate-y-1 shadow-[5px_5px_0_var(--neo-ink)]" : ""}`}
              title={provider.name}
            >
              {provider.name}
            </div>
          ))}
        </div>
      </div>

      <div className="mx-auto max-w-md border-2 border-[var(--neo-ink)] bg-[#fff1bf] p-5 shadow-[4px_4px_0_var(--neo-ink)] md:hidden">
        <p className="mb-4 text-center text-sm font-black uppercase tracking-[0.12em] text-[var(--neo-ink)]">One request, routed where it fits</p>
        <div className="flex flex-col items-center gap-2">
          <div className="w-full border-2 border-[var(--neo-ink)] bg-[#d9f2f4] p-3 text-center text-sm font-bold text-[var(--neo-ink)]">CLI tools &amp; SDKs</div>
          <span className="material-symbols-outlined text-[var(--neo-ink)]">south</span>
          <div className="w-full border-2 border-[var(--neo-ink)] bg-[var(--md-warning-container)] p-3 text-center text-sm font-black text-[var(--neo-ink)] shadow-[3px_3px_0_var(--neo-ink)]">9Router hub</div>
          <span className="material-symbols-outlined text-[var(--neo-ink)]">south</span>
          <div className="grid w-full grid-cols-2 gap-2">
            {PROVIDERS.map((provider) => (
              <div key={provider.id} className={`border-2 border-[var(--neo-ink)] p-2 text-center text-xs font-bold text-[var(--neo-ink)] ${provider.tone}`}>{provider.name}</div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
