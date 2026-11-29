"use client";

import { useEffect } from "react";
import gsap from "gsap";
import ScrollTrigger from "gsap/ScrollTrigger";

/**
 * Lenis smooth scrolling wired into the GSAP ticker so ScrollTrigger stays in
 * lockstep with the virtual scroll position. Disabled wholesale when the user
 * asks for reduced motion, in which case the page keeps native scrolling.
 */
export default function SmoothScroll({ children }) {
  useEffect(() => {
    gsap.registerPlugin(ScrollTrigger);

    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    let lenis = null;
    let tick = null;
    let cancelled = false;

    const onAnchorClick = (event) => {
      if (!lenis) return;
      const link = event.target instanceof Element ? event.target.closest('a[href^="#"]') : null;
      if (!link) return;
      const id = link.getAttribute("href");
      if (!id || id === "#") return;
      const target = document.querySelector(id);
      if (!target) return;
      event.preventDefault();
      lenis.scrollTo(target, { offset: -84, duration: 1.25 });
    };

    async function boot() {
      if (reduced.matches) return;
      const { default: Lenis } = await import("lenis");
      if (cancelled) return;

      lenis = new Lenis({
        duration: 1.1,
        easing: (t) => Math.min(1, 1.001 - Math.pow(2, -10 * t)),
        smoothWheel: true,
        wheelMultiplier: 1,
        touchMultiplier: 1.6,
        gestureOrientation: "vertical",
      });

      lenis.on("scroll", ScrollTrigger.update);
      tick = (time) => lenis.raf(time * 1000);
      gsap.ticker.add(tick);
      gsap.ticker.lagSmoothing(0);

      document.documentElement.classList.add("lenis-active");
      document.addEventListener("click", onAnchorClick);
      window.__lenis = lenis;
    }

    boot();

    const onMotionChange = () => window.location.reload();
    reduced.addEventListener?.("change", onMotionChange);

    return () => {
      cancelled = true;
      reduced.removeEventListener?.("change", onMotionChange);
      document.removeEventListener("click", onAnchorClick);
      document.documentElement.classList.remove("lenis-active");
      if (tick) gsap.ticker.remove(tick);
      if (lenis) lenis.destroy();
      if (window.__lenis === lenis) delete window.__lenis;
    };
  }, []);

  return children;
}
