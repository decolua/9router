"use client";
import { useRouter } from "next/navigation";
import TopBar from "./components/TopBar";
import Hero from "./components/Hero";
import Metrics from "./components/Metrics";
import Capabilities from "./components/Capabilities";
import Pipeline from "./components/Pipeline";
import Endpoint from "./components/Endpoint";
import Faq from "./components/Faq";
import Cta from "./components/Cta";
import SiteFooter from "./components/SiteFooter";

export default function LandingPage() {
  const router = useRouter();
  const go = (href) => router.push(href);

  return (
    <div id="lp-root" className="lp relative min-h-dvh overflow-x-hidden bg-[var(--md-surface)] font-sans text-[var(--md-on-surface)] antialiased">
      {/* ambient tonal wash — theme roles only, never black */}
      <div aria-hidden="true" className="pointer-events-none fixed inset-0 z-0 overflow-hidden">
        <div className="absolute -left-40 top-[-12rem] h-[30rem] w-[30rem] rounded-full bg-[var(--md-primary-container)] opacity-70 blur-[100px]" />
        <div className="absolute right-[-14rem] top-44 h-[26rem] w-[26rem] rounded-full bg-[var(--md-tertiary-container)] opacity-60 blur-[100px]" />
        <div className="absolute bottom-24 left-1/3 h-[24rem] w-[24rem] rounded-full bg-[var(--md-secondary-container)] opacity-60 blur-[110px]" />
      </div>

      <div className="relative z-10">
        <TopBar onDashboard={() => go("/dashboard")} />
        <main className="mx-auto w-full max-w-[1180px] px-4 pb-8 sm:px-6">
          <Hero onDashboard={() => go("/dashboard")} onDocs={() => go("/dashboard/endpoint")} />
          <Metrics />
          <Capabilities />
          <Pipeline />
          <Endpoint />
          <Faq />
          <Cta onDashboard={() => go("/dashboard")} />
        </main>
        <SiteFooter />
      </div>
    </div>
  );
}
