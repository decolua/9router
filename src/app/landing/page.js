"use client";
import { useRouter } from "next/navigation";
import { MotionConfig } from "motion/react";
import Navigation from "./components/Navigation";
import SmoothScroll from "./components/SmoothScroll";
import ScrollFX from "./components/ScrollFX";
import HeroSection from "./components/HeroSection";
import FlowAnimation from "./components/FlowAnimation";
import HowItWorks from "./components/HowItWorks";
import Features from "./components/Features";
import GetStarted from "./components/GetStarted";
import Footer from "./components/Footer";
import LandingFX from "./components/LandingFX";
import "./landing-fx.css";
export default function LandingPage() {
  const router = useRouter();
  return (
    <SmoothScroll>
      <MotionConfig reducedMotion="user">
      <div className="lp-shell relative overflow-x-hidden bg-transparent font-sans text-text-main antialiased selection:bg-[var(--md-secondary-container)] selection:text-[var(--neo-ink)]">
        <div aria-hidden="true" className="pointer-events-none fixed inset-x-0 top-0 z-[70] h-[3px] origin-left scale-x-0 bg-[var(--md-primary)]" data-scroll-progress />
        <ScrollFX />
        <LandingFX />
        <div className="relative z-10">
          <Navigation />
          <main>
            <div className="relative"><HeroSection /><div className="flex justify-center px-4 pb-14 md:pb-20"><FlowAnimation /></div></div>
            <GetStarted />
            <HowItWorks />
            <Features />
            <section className="relative overflow-hidden px-6 py-10 md:py-14">
              <div
                className="relative z-10 mx-auto max-w-6xl overflow-hidden rounded-[32px] px-7 py-12 text-center sm:px-10 md:px-14 md:py-16"
                style={{
                  background: "linear-gradient(160deg, color-mix(in srgb, var(--md-primary-container) 100%, white 0%) 0%, color-mix(in srgb, var(--md-primary-container) 74%, #ffffff) 100%)",
                  border: "1px solid color-mix(in srgb, var(--md-primary) 12%, transparent)",
                }}
              >
                <div aria-hidden="true" className="pointer-events-none absolute -right-24 -top-24 h-72 w-72 rounded-full bg-[var(--md-primary)] opacity-[0.07]" />
                <span data-reveal className="mb-6 inline-flex h-8 items-center rounded-full bg-[var(--md-surface-container-lowest)] px-4 text-[11px] font-semibold uppercase tracking-[0.14em] text-[var(--md-on-surface-variant)]">One endpoint. More room to build.</span>
                <h2 className="mx-auto mb-5 max-w-3xl text-4xl font-semibold leading-tight tracking-[-0.03em] md:text-6xl">
                  {["Ready", "to", "simplify", "your"].map((word) => (
                    <span key={word} className="inline-block overflow-hidden pb-1 align-bottom"><span data-word className="inline-block">{word}&nbsp;</span></span>
                  ))}
                  <span className="inline-block overflow-hidden pb-1 align-bottom"><span data-word className="inline-block text-[var(--md-primary)]">AI&nbsp;infrastructure?</span></span>
                </h2>
                <p data-reveal className="mx-auto mb-8 max-w-2xl text-[15px] leading-relaxed text-[var(--md-on-surface-variant)] md:text-base">Join developers streamlining their AI integrations with free, open-source 9Router.</p>
                <div data-reveal className="flex flex-col justify-center gap-3 sm:flex-row"><button onClick={() => router.push("/dashboard")} className="h-[52px] rounded-full bg-[var(--md-primary)] px-8 text-[15px] font-semibold text-white transition-transform hover:-translate-y-0.5">Start free</button><button onClick={() => window.open("https://github.com/serenhope/9router#readme", "_blank")} className="h-[52px] rounded-full bg-[var(--md-surface-container-lowest)] px-8 text-[15px] font-semibold text-[var(--neo-ink)] transition-colors hover:bg-[var(--md-surface-container)]">Read documentation</button></div>
              </div>
            </section>
          </main>
          <Footer />
        </div>
        <style jsx global>{`
          @keyframes float { 0%, 100% { transform: translateY(0); } 50% { transform: translateY(-8px); } }
          @keyframes dash { to { stroke-dashoffset: -20; } }
          html.lenis-active { scroll-behavior: auto !important; }
          html.lenis-active, html.lenis-active body { height: auto; }
          html.lenis-active [data-reveal], html.lenis-active [data-reveal-group] > * { will-change: transform, opacity; }
          @media (prefers-reduced-motion: reduce) { html.lenis-active [data-reveal] { opacity: 1 !important; transform: none !important; } }
        `}</style>
      </div>
      </MotionConfig>
    </SmoothScroll>
  );
}
