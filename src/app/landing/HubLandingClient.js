"use client";

import { useState, useEffect, useMemo } from "react";
import Link from "next/link";
import { motion, AnimatePresence, MotionConfig } from "framer-motion";
import BrandLogo from "@/shared/components/BrandLogo";
import HeaderLanguage from "@/shared/components/HeaderLanguage";
import ThemeToggle from "@/shared/components/ThemeToggle";
import { BRAND } from "@/shared/constants/brand";

// Never expose "combo" / "COMBO" labels on the public landing page.
const CATEGORY_LABELS = {
  all: "All Models",
  llm: "LLM",
  embedding: "Embedding",
  image: "Image",
  video: "Video",
  tts: "TTS",
  stt: "STT",
};

const SPRING_SNAPPY = { type: "spring", stiffness: 380, damping: 30, mass: 0.8 };
const SPRING_SMOOTH = { type: "spring", stiffness: 260, damping: 28, mass: 0.9 };

const heroContainer = {
  hidden: { opacity: 0 },
  show: {
    opacity: 1,
    transition: { staggerChildren: 0.08, delayChildren: 0.05 },
  },
};

const heroItem = {
  hidden: { opacity: 0, y: 16 },
  show: { opacity: 1, y: 0, transition: SPRING_SMOOTH },
};

function isComboValue(val) {
  return String(val || "").trim().toLowerCase() === "combo";
}

function getDisplayCategory(category) {
  if (!category || isComboValue(category)) return null;
  return String(category).toUpperCase();
}

function getDisplayProvider(model) {
  if (model?.provider && !isComboValue(model.provider)) return model.provider;
  if (model?.source_type && !isComboValue(model.source_type)) return model.source_type;
  return BRAND.shortName;
}

export default function HubLandingClient() {
  const [models, setModels] = useState([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("all");
  const [copiedId, setCopiedId] = useState(null);

  useEffect(() => {
    let active = true;
    fetch("/api/public/model-show", { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => {
        if (active) setModels(Array.isArray(d?.data) ? d.data : []);
      })
      .catch(() => {
        if (active) setModels([]);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, []);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return models.filter((m) => {
      if (category !== "all" && m.category !== category) return false;
      if (!q) return true;
      return (
        String(m.id || "").toLowerCase().includes(q) ||
        String(m.name || "").toLowerCase().includes(q) ||
        String(getDisplayProvider(m)).toLowerCase().includes(q)
      );
    });
  }, [models, query, category]);

  const copyText = (text, key) => {
    if (!navigator?.clipboard) return;
    navigator.clipboard.writeText(text).then(() => {
      setCopiedId(key);
      setTimeout(() => setCopiedId(null), 1500);
    }).catch(() => {});
  };

  return (
    <MotionConfig reducedMotion="user">
      <div className="min-h-dvh bg-bg text-text-main relative overflow-x-hidden flex flex-col">
        {/* Ambient Bio-Digital Orbs */}
        <div
          className="ah-orb w-96 h-96 -top-24 -left-24"
          style={{ background: "hsla(186, 100%, 50%, 0.16)" }}
        />
        <div
          className="ah-orb w-[28rem] h-[28rem] top-1/3 -right-32"
          style={{ background: "hsla(277, 71%, 60%, 0.14)", animationDelay: "-8s" }}
        />

        {/* Top Navigation */}
        <motion.header
          initial={{ opacity: 0, y: -12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={SPRING_SMOOTH}
          className="relative z-10 border-b border-border backdrop-blur-md bg-sidebar"
        >
          <div className="max-w-6xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-4">
            <Link href="/" className="flex items-center gap-3 min-h-[44px]">
              <motion.div whileHover={{ rotate: 6, scale: 1.04 }} transition={SPRING_SNAPPY}>
                <BrandLogo size={36} className="rounded-xl shrink-0" />
              </motion.div>
              <div className="flex flex-col">
                <span className="font-semibold tracking-tight text-text-main leading-tight">
                  {BRAND.name}
                </span>
                <span className="text-[11px] text-text-muted hidden sm:block">
                  {BRAND.subtitle}
                </span>
              </div>
            </Link>

            <nav className="flex items-center gap-2 sm:gap-3">
              <a
                href={BRAND.parentUrl}
                target="_blank"
                rel="noreferrer"
                className="min-h-[44px] px-3 flex items-center text-sm text-text-muted hover:text-text-main transition-colors"
              >
                Agentopia
              </a>
              <Link
                href="/login"
                className="min-h-[44px] px-4 flex items-center rounded-lg border border-border text-sm font-medium text-text-main hover:bg-surface-2 transition-colors"
              >
                Login
              </Link>
              <Link
                href="/dashboard"
                className="min-h-[44px] px-4 flex items-center rounded-lg bg-primary hover:bg-primary-hover text-white text-sm font-medium transition-colors"
              >
                Dashboard
              </Link>
              <div className="flex h-9 items-center gap-0.5 rounded-full lg-inset p-0.5">
                <ThemeToggle />
                <HeaderLanguage />
              </div>
            </nav>
          </div>
        </motion.header>

        {/* Hero + OpenAI-Compatible Endpoint */}
        <main className="relative z-10 flex-1 max-w-6xl w-full mx-auto px-4 sm:px-6 py-10 sm:py-14">
          <motion.section
            variants={heroContainer}
            initial="hidden"
            animate="show"
            className="max-w-3xl mb-10"
          >
            <motion.div
              variants={heroItem}
              className="inline-flex items-center gap-2 px-3 py-1 rounded-full border border-border bg-surface-2 text-xs text-text-muted mb-4"
            >
              <span className="w-2 h-2 rounded-full bg-[var(--ah-mint-400)]" />
              <span>OpenAI-Compatible Multi-LLM Collective</span>
            </motion.div>
            <motion.h1
              variants={heroItem}
              className="text-3xl sm:text-4xl font-bold tracking-tight text-text-main mb-3"
            >
              {BRAND.name}
            </motion.h1>
            <motion.p
              variants={heroItem}
              className="text-base sm:text-lg text-text-muted mb-6"
            >
              {BRAND.tagline}
            </motion.p>

            <motion.div
              variants={heroItem}
              className="flex flex-wrap items-center gap-2 p-3 rounded-xl border border-border bg-surface"
            >
              <span className="text-xs font-medium text-text-muted px-2">Base URL</span>
              <code className="text-xs sm:text-sm font-mono text-text-main flex-1 truncate">
                {BRAND.url}/v1
              </code>
              <motion.button
                type="button"
                whileTap={{ scale: 0.95 }}
                transition={SPRING_SNAPPY}
                onClick={() => copyText(`${BRAND.url}/v1`, "base-url")}
                className="min-h-[44px] px-3 rounded-lg border border-border text-xs font-medium hover:bg-surface-2 transition-colors"
              >
                {copiedId === "base-url" ? "Copied" : "Copy"}
              </motion.button>
            </motion.div>
          </motion.section>

          {/* Filter Bar with shared-layout spring pill */}
          <motion.section
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ ...SPRING_SMOOTH, delay: 0.18 }}
            className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-6"
          >
            <div className="flex flex-wrap gap-1.5">
              {Object.entries(CATEGORY_LABELS).map(([key, label]) => {
                const active = category === key;
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setCategory(key)}
                    className={`relative min-h-[44px] px-3.5 rounded-lg text-xs font-medium transition-colors border ${
                      active
                        ? "text-white border-transparent"
                        : "bg-surface text-text-muted border-border hover:text-text-main"
                    }`}
                  >
                    {active && (
                      <motion.span
                        layoutId="hub-category-pill"
                        transition={SPRING_SNAPPY}
                        className="absolute inset-0 rounded-lg bg-primary -z-10"
                      />
                    )}
                    <span className="relative z-10">{label}</span>
                  </button>
                );
              })}
            </div>

            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search model ID or provider..."
              className="min-h-[44px] w-full sm:w-64 px-3.5 rounded-lg border border-border bg-surface text-sm text-text-main focus:outline-none"
            />
          </motion.section>

          {/* Dynamic Model Directory */}
          {loading ? (
            <div className="py-16 text-center text-sm text-text-muted">
              Loading registered models...
            </div>
          ) : filtered.length === 0 ? (
            <motion.div
              initial={{ opacity: 0, scale: 0.98 }}
              animate={{ opacity: 1, scale: 1 }}
              transition={SPRING_SMOOTH}
              className="p-8 rounded-2xl border border-border bg-surface text-center"
            >
              <p className="text-sm text-text-muted mb-4">
                {models.length === 0
                  ? "No models are curated in Model Showcase yet."
                  : "No models match your current filter."}
              </p>
              <Link
                href="/dashboard/model-show"
                className="inline-flex items-center min-h-[44px] px-4 rounded-lg bg-primary text-white text-sm font-medium hover:bg-primary-hover transition-colors"
              >
                Manage Model Showcase
              </Link>
            </motion.div>
          ) : (
            <motion.div
              layout
              className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4"
            >
              <AnimatePresence mode="popLayout">
                {filtered.map((m, idx) => {
                  const badge = getDisplayCategory(m.category);
                  const providerLabel = getDisplayProvider(m);
                  return (
                    <motion.div
                      key={m.id}
                      layout
                      initial={{ opacity: 0, y: 14, scale: 0.97 }}
                      animate={{ opacity: 1, y: 0, scale: 1 }}
                      exit={{ opacity: 0, scale: 0.96 }}
                      transition={{ ...SPRING_SMOOTH, delay: Math.min(idx * 0.03, 0.24) }}
                      whileHover={{ y: -3 }}
                      whileTap={{ scale: 0.985 }}
                      className="p-4 rounded-xl border border-border bg-surface flex flex-col justify-between gap-3"
                    >
                      <div>
                        <div className="flex items-start justify-between gap-2 mb-2">
                          <h2 className="text-sm font-semibold text-text-main break-words">
                            {m.name || m.id}
                          </h2>
                          {badge && (
                            <span className="shrink-0 px-2 py-0.5 rounded text-[10px] font-medium uppercase bg-surface-2 text-text-muted border border-border">
                              {badge}
                            </span>
                          )}
                        </div>
                        <code className="block text-xs font-mono text-text-muted break-all bg-surface-2 px-2 py-1 rounded">
                          {m.id}
                        </code>
                        {m.description && (
                          <p className="text-xs text-text-muted mt-2 line-clamp-2">
                            {m.description}
                          </p>
                        )}
                      </div>

                      <div className="flex items-center justify-between pt-2 border-t border-border-subtle">
                        <span className="text-[11px] text-text-subtle">
                          {providerLabel}
                        </span>
                        <motion.button
                          type="button"
                          whileTap={{ scale: 0.94 }}
                          transition={SPRING_SNAPPY}
                          onClick={() => copyText(m.id, m.id)}
                          className="min-h-[36px] px-2.5 rounded-md text-xs text-text-muted hover:text-text-main hover:bg-surface-2 transition-colors"
                        >
                          {copiedId === m.id ? "Copied" : "Copy ID"}
                        </motion.button>
                      </div>
                    </motion.div>
                  );
                })}
              </AnimatePresence>
            </motion.div>
          )}
        </main>

        <footer className="relative z-10 border-t border-border py-6 px-4 sm:px-6 text-xs text-text-muted">
          <div className="max-w-6xl mx-auto flex flex-col sm:flex-row items-center justify-between gap-2">
            <span>{BRAND.name} — {BRAND.subtitle}</span>
            <a
              href={BRAND.parentUrl}
              target="_blank"
              rel="noreferrer"
              className="hover:text-text-main transition-colors"
            >
              Part of Agentopia ({BRAND.parentUrl})
            </a>
          </div>
        </footer>
      </div>
    </MotionConfig>
  );
}
