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
export default function LandingPage() {
  const router = useRouter();
  return (
    <SmoothScroll>
      <MotionConfig reducedMotion="user">
      <div className="relative overflow-x-hidden bg-transparent font-sans text-text-main antialiased selection:bg-[var(--md-secondary-container)] selection:text-[var(--neo-ink)]">
        <div aria-hidden="true" className="pointer-events-none fixed inset-x-0 top-0 z-[70] h-[3px] origin-left scale-x-0 bg-[var(--md-primary)]" data-scroll-progress />
        <ScrollFX />
        <div className="relative z-10">
          <Navigation />
          <main>
            <div className="relative"><HeroSection /><div className="flex justify-center px-4 pb-14 md:pb-20"><FlowAnimation /></div></div>
            <GetStarted />
            <HowItWorks />
            <Features />
            <section className="relative overflow-hidden border-y-2 border-[var(--neo-ink)] bg-[var(--md-primary-container)] px-6 py-16 md:py-24">
              <div className="relative z-10 mx-auto max-w-5xl border-2 border-[var(--neo-ink)] bg-[var(--md-surface-container-lowest)] p-7 text-center shadow-[8px_8px_0_var(--neo-ink)] sm:p-10 md:p-14">
                <span data-reveal className="mb-6 inline-flex border-2 border-[var(--neo-ink)] bg-[var(--md-warning-container)] px-3 py-1 text-xs font-extrabold uppercase tracking-[0.15em] shadow-[3px_3px_0_var(--neo-ink)]">One endpoint. More room to build.</span>
                <h2 className="mx-auto mb-6 max-w-3xl text-4xl font-black leading-tight md:text-6xl">
                  {["Ready", "to", "simplify", "your"].map((word) => (
                    <span key={word} className="inline-block overflow-hidden pb-1 align-bottom"><span data-word className="inline-block">{word}&nbsp;</span></span>
                  ))}
                  <span className="inline-block overflow-hidden pb-1 align-bottom"><span data-word className="inline-block text-[var(--md-primary)]">AI&nbsp;infrastructure?</span></span>
                </h2>
                <p data-reveal className="mx-auto mb-9 max-w-2xl text-lg leading-relaxed text-[var(--md-on-surface-variant)] md:text-xl">Join developers streamlining their AI integrations with free, open-source 9Router.</p>
                <div data-reveal className="flex flex-col justify-center gap-4 sm:flex-row"><button onClick={() => router.push("/dashboard")} className="h-14 border-2 border-[var(--neo-ink)] bg-[var(--md-primary)] px-8 text-base font-extrabold text-[var(--neo-ink)] shadow-[5px_5px_0_var(--neo-ink)] transition-transform hover:translate-x-0.5 hover:translate-y-0.5 hover:shadow-[3px_3px_0_var(--neo-ink)]">Start free →</button><button onClick={() => window.open("https://github.com/serenhope/9router#readme", "_blank")} className="h-14 border-2 border-[var(--neo-ink)] bg-[var(--md-surface-container-lowest)] px-8 text-base font-extrabold text-[var(--neo-ink)] shadow-[5px_5px_0_var(--neo-ink)] transition-transform hover:translate-x-0.5 hover:translate-y-0.5 hover:shadow-[3px_3px_0_var(--neo-ink)]">Read documentation ↗</button></div>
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
