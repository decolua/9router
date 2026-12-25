"use client";

import { useEffect } from "react";
import { usePathname } from "next/navigation";

// Lenis + GSAP ScrollTrigger, initialized once per client session.
// Disabled on reduced-motion, touch and low-memory hosts to keep weak VPS light.
export default function MotionShell({ children }) {
  const pathname = usePathname();

  useEffect(() => {
    document.documentElement.dataset.page = String(pathname || "").replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "");
  }, [pathname]);

  useEffect(() => {
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const smallHost = (navigator.deviceMemory || 8) <= 2;
    if (reduce || smallHost || window.matchMedia("(pointer: coarse)").matches) return undefined;

    let lenis = null;
    let raf = 0;
    let gsap = null;
    let ScrollTrigger = null;
    let cancelled = false;

    (async () => {
      const [{ default: Lenis }, gsapMod, stMod] = await Promise.all([
        import("lenis"),
        import("gsap"),
        import("gsap/ScrollTrigger"),
      ]);
      if (cancelled) return;
      gsap = gsapMod.gsap || gsapMod.default;
      ScrollTrigger = stMod.ScrollTrigger || stMod.default;
      gsap.registerPlugin(ScrollTrigger);

      lenis = new Lenis({ duration: 0.7, smoothWheel: true, wheelMultiplier: 0.9 });
      lenis.on("scroll", ScrollTrigger.update);
      const tick = (t) => {
        lenis?.raf(t);
        raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
      initWordReveals(gsap, ScrollTrigger);
    })();

    return () => {
      cancelled = true;
      if (raf) cancelAnimationFrame(raf);
      lenis?.destroy();
      ScrollTrigger?.getAll().forEach((t) => t.kill());
    };
  }, []);

  useEffect(() => {
    let gsap = null;
    let ScrollTrigger = null;
    let cancelled = false;
    (async () => {
      const [gsapMod, stMod] = await Promise.all([import("gsap"), import("gsap/ScrollTrigger")]);
      if (cancelled) return;
      gsap = gsapMod.gsap || gsapMod.default;
      ScrollTrigger = stMod.ScrollTrigger || stMod.default;
      gsap.registerPlugin(ScrollTrigger);
      initWordReveals(gsap, ScrollTrigger);
    })();
    return () => { cancelled = true; };
  }, [pathname]);

  return children;
}

function initWordReveals(gsap, ScrollTrigger) {
  const nodes = document.querySelectorAll("[data-reveal-title]:not([data-split])");
  nodes.forEach((el) => {
    el.setAttribute("data-split", "1");
    const words = (el.textContent || "").trim().split(/\s+/);
    if (words.length < 2) return;
    el.textContent = "";
    words.forEach((word, i) => {
      const span = document.createElement("span");
      span.className = "motion-word";
      span.textContent = word;
      span.style.display = "inline-block";
      if (i < words.length - 1) el.appendChild(span), el.appendChild(document.createTextNode(" "));
      else el.appendChild(span);
    });
    const scroller = el.closest(".overflow-y-auto") || undefined;
    const inView = (() => {
      const r = el.getBoundingClientRect();
      const sr = scroller ? scroller.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
      return r.top < sr.bottom * 0.95 && r.bottom > sr.top;
    })();
    const vars = { y: 0, opacity: 1, duration: 0.4, stagger: 0.05, ease: "power2.out" };
    if (inView) {
      gsap.to(el.querySelectorAll(".motion-word"), vars);
    } else {
      gsap.fromTo(el.querySelectorAll(".motion-word"), { y: 10, opacity: 0 }, {
        ...vars,
        scrollTrigger: { trigger: el, scroller, start: "top 92%", once: true },
      });
    }
  });
}
