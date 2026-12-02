"use client";
import Image from "next/image";
export default function Footer() {
  return (
    <footer className="border-t-2 border-[var(--neo-ink)] bg-[var(--md-surface-container)] px-6 pb-8 pt-12 md:pt-16">
      <div className="mx-auto max-w-7xl">
        <div className="grid gap-10 border-b-2 border-[var(--neo-ink)] pb-10 sm:grid-cols-2 lg:grid-cols-[1.5fr_1fr_1fr_1fr] lg:gap-8 lg:pb-14">
          <div className="sm:col-span-2 lg:col-span-1">
            <a href="/" className="mb-5 inline-flex items-center gap-3"><Image src="/providers/v11/9router-logo.png" alt="" width={40} height={40} className="size-10 object-contain" unoptimized /><span className="text-xl font-black text-[var(--neo-ink)]">9Router</span></a>
            <p className="mb-5 max-w-xs text-sm leading-relaxed text-[var(--md-on-surface-variant)]">Connect, route, and manage your AI providers from one endpoint.</p>
            <a className="inline-flex border-b-2 border-[var(--neo-ink)] pb-1 text-sm font-bold text-[var(--neo-ink)] hover:text-[var(--md-primary)]" href="https://github.com/serenhope/9router" target="_blank" rel="noopener noreferrer" aria-label="9Router on GitHub">GitHub ↗</a>
          </div>
          <div className="flex flex-col gap-3"><h4 className="mb-1 font-black text-[var(--neo-ink)]">Product</h4><a className="text-sm font-medium text-[var(--md-on-surface-variant)] hover:text-[var(--md-primary)]" href="#features">Features</a><a className="text-sm font-medium text-[var(--md-on-surface-variant)] hover:text-[var(--md-primary)]" href="/dashboard">Dashboard</a><a className="text-sm font-medium text-[var(--md-on-surface-variant)] hover:text-[var(--md-primary)]" href="https://github.com/serenhope/9router" target="_blank" rel="noopener noreferrer">Changelog</a></div>
          <div className="flex flex-col gap-3"><h4 className="mb-1 font-black text-[var(--neo-ink)]">Resources</h4><a className="text-sm font-medium text-[var(--md-on-surface-variant)] hover:text-[var(--md-primary)]" href="https://github.com/serenhope/9router#readme" target="_blank" rel="noopener noreferrer">Documentation</a><a className="text-sm font-medium text-[var(--md-on-surface-variant)] hover:text-[var(--md-primary)]" href="https://github.com/serenhope/9router" target="_blank" rel="noopener noreferrer">GitHub repository</a><a className="text-sm font-medium text-[var(--md-on-surface-variant)] hover:text-[var(--md-primary)]" href="https://www.npmjs.com/package/9router" target="_blank" rel="noopener noreferrer">NPM package</a></div>
          <div className="flex flex-col gap-3"><h4 className="mb-1 font-black text-[var(--neo-ink)]">Legal</h4><a className="text-sm font-medium text-[var(--md-on-surface-variant)] hover:text-[var(--md-primary)]" href="https://github.com/serenhope/9router/blob/main/LICENSE" target="_blank" rel="noopener noreferrer">MIT License</a></div>
        </div>
        <div className="flex flex-col items-start justify-between gap-4 pt-6 sm:flex-row sm:items-center"><p className="text-xs font-medium text-[var(--md-on-surface-variant)]">© 2025 9Router. All rights reserved.</p><div className="flex gap-5"><a className="text-xs font-bold text-[var(--md-on-surface-variant)] hover:text-[var(--md-primary)]" href="https://github.com/serenhope/9router" target="_blank" rel="noopener noreferrer">GitHub ↗</a><a className="text-xs font-bold text-[var(--md-on-surface-variant)] hover:text-[var(--md-primary)]" href="https://www.npmjs.com/package/9router" target="_blank" rel="noopener noreferrer">NPM ↗</a></div></div>
      </div>
    </footer>
  );
}
