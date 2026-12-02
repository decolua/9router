import Navigation from "./components/Navigation";
import HeroSection from "./components/HeroSection";
import GetStarted from "./components/GetStarted";
import Features from "./components/Features";
import Footer from "./components/Footer";
import "./landing.css";

/**
 * Landing — flat edition. No fx layer, no scroll hijack, no reveal/split type.
 * Section order and geometry are new: centered hero + endpoint console,
 * timeline/terminal split, sticky feature rail, wide CTA plate.
 */
export default function LandingPage() {
  return (
    <div className="min-h-screen bg-[var(--md-surface)] font-sans antialiased">
      <Navigation />
      <main>
        <HeroSection />
        <GetStarted />
        <Features />

        <section className="px-5 py-10 md:py-14">
          <div className="lp2-cta mx-auto max-w-5xl overflow-hidden px-7 py-12 text-center sm:px-10 md:px-16 md:py-16">
            <span className="lp2-chip lp2-chip--paper">
              One endpoint. More room to build.
            </span>
            <h2 className="lp-cta-title mx-auto mt-6 max-w-2xl text-[32px] font-bold leading-[1.06] tracking-[-0.035em] md:text-[52px]">
              Ready to simplify your AI infrastructure?
            </h2>
            <p className="mx-auto mt-4 max-w-xl text-[14.5px] leading-relaxed opacity-90 md:text-base">
              Join developers streamlining their AI integrations with free,
              open-source 9Router.
            </p>
            <div className="mt-8 flex flex-col justify-center gap-3 sm:flex-row">
              <a href="/dashboard" className="lp2-btn lp2-btn--fill">
                Start free
                <span className="material-symbols-outlined text-[18px]">
                  arrow_forward
                </span>
              </a>
              <a
                href="https://github.com/serenhope/9router#readme"
                target="_blank"
                rel="noopener noreferrer"
                className="lp2-btn lp2-btn--paper"
              >
                Read documentation
              </a>
            </div>
          </div>
        </section>
      </main>
      <Footer />
    </div>
  );
}
