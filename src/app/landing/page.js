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
    <div className="lp-root min-h-screen bg-transparent font-sans antialiased">
      <Navigation />
      <main>
        <HeroSection />
        <GetStarted />
        <Features />
      </main>
      <Footer />
    </div>
  );
}
