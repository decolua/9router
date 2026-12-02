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
            <section className="relative overflow-hidden px-6 py-14 md:py-20">
              <div className="relative z-10 mx-auto max-w-6xl">
                <div className="lg-glass relative overflow-hidden rounded-[34px] px-7 py-12 text-center sm:px-10 md:px-14 md:py-16">
                  <div aria-hidden="true" className="lg-rings"><i /><i /><i /></div>
                  <div aria-hidden="true" className="pointer-events-none absolute -left-24 -top-24 h-72 w-72 rounded-full" style={{ background: "radial-gradient(circle, color-mix(in srgb, var(--md-primary-container) 90%, transparent) 0%, transparent 70%)" }} />
                  <div aria-hidden="true" className="pointer-events-none absolute -bottom-24 -right-16 h-72 w-72 rounded-full" style={{ background: "radial-gradient(circle, rgba(255,138,183,0.35) 0%, transparent 70%)" }} />
                  <span data-reveal className="relative mb-6 inline-flex h-8 items-center gap-2 rounded-full border border-[color-mix(in_srgb,var(--md-primary)_18%,transparent)] bg-white/60 px-4 text-[11px] font-semibold uppercase tracking-[0.14em] text-[var(--md-on-surface-variant)]">
                    <span className="h-1.5 w-1.5 rounded-full bg-[var(--md-primary)]" />
                    one endpoint / more room to build
                  </span>
                  <h2 className="relative mx-auto mb-5 max-w-3xl text-4xl font-semibold leading-tight tracking-[-0.03em] md:text-6xl">
                    {["Ready", "to", "simplify", "your"].map((word) => (
                      <span key={word} className="inline-block overflow-hidden pb-1 align-bottom"><span data-word className="inline-block">{word}&nbsp;</span></span>
                    ))}
                    <span className="inline-block overflow-hidden pb-1 align-bottom"><span data-word className="lg-grad inline-block">AI&nbsp;infrastructure?</span></span>
                  </h2>
                  <p data-reveal className="relative mx-auto mb-8 max-w-2xl text-[15px] leading-relaxed text-[var(--md-on-surface-variant)] md:text-base">Join developers streamlining their AI integrations with free, open-source 9Router.</p>
                  <div data-reveal className="relative flex flex-col justify-center gap-3 sm:flex-row">
                    <button onClick={() => router.push("/dashboard")} className="lg-shine h-[52px] rounded-full bg-[var(--md-primary)] px-8 text-[15px] font-semibold text-white transition-transform hover:-translate-y-0.5">Start free</button>
                    <button onClick={() => window.open("https://github.com/serenhope/9router#readme", "_blank")} className="lg-glass h-[52px] rounded-full px-8 text-[15px] font-semibold text-[var(--neo-ink)] transition-transform hover:-translate-y-0.5">Read documentation</button>
                  </div>
                </div>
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
