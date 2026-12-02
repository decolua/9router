import Navigation from "./components/Navigation";
import HeroSection from "./components/HeroSection";
import GetStarted from "./components/GetStarted";
import Features from "./components/Features";
import Footer from "./components/Footer";
import "./landing.css";

/**
 * Landing — flat edition. No fx layer, no scroll hijack, no reveal/split type.
 * Section order and geometry are new: centered hero + endpoint console,
 * timeline/terminal split, sticky feature rail, plain closing block.
 */
export default function LandingPage() {
  return (
    <div className="lp-root min-h-screen bg-[var(--md-surface)] font-sans antialiased">
      <Navigation />
      <main>
        <HeroSection />
        <GetStarted />
        <Features />

        {/* closing block — normal tonal card, no stretched/curved plate */}
        <section className="px-5 pb-16 pt-6 md:pb-20">
          <div className="lp2-card mx-auto max-w-4xl px-6 py-10 text-center md:px-10 md:py-12">
            <div className="mx-auto max-w-xl">
              <h2 className="lp-cta-title text-[var(--neo-ink)]">
              Ready to simplify your AI infrastructure?
            </h2>
            <p className="mx-auto mt-4 max-w-lg text-[14.5px] leading-relaxed text-[var(--md-on-surface-variant)] md:text-base">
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
                className="lp2-btn lp2-btn--soft"
              >
                Read documentation
              </a>
            </div>
            </div>
          </div>
        </section>
      </main>
      <Footer />
    </div>
  );
}
