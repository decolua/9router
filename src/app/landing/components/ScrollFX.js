"use client";

import { useEffect } from "react";
import gsap from "gsap";
import ScrollTrigger from "gsap/ScrollTrigger";

/**
 * Scroll choreography for the marketing page.
 *
 * Everything is opt-in through data attributes and is torn down through
 * gsap.matchMedia(), so a visitor with prefers-reduced-motion gets a completely
 * static page and nothing here runs.
 */
export default function ScrollFX() {
  useEffect(() => {
    gsap.registerPlugin(ScrollTrigger);
    const mm = gsap.matchMedia();

    mm.add("(prefers-reduced-motion: no-preference)", () => {
      const q = gsap.utils.selector(document);

      /* Thin progress rail under the navigation. */
      if (document.querySelector("[data-scroll-progress]")) {
        gsap.fromTo(
          "[data-scroll-progress]",
          { scaleX: 0 },
          {
            scaleX: 1,
            ease: "none",
            scrollTrigger: {
              trigger: document.documentElement,
              start: "top top",
              end: "bottom bottom",
              scrub: 0.2,
              invalidateOnRefresh: true,
            },
          }
        );
      }

      /* Hero: headline lines rise, supporting blocks settle, layers drift. */
      gsap
        .timeline({ defaults: { ease: "power3.out" } })
        .from("[data-hero-line]", { yPercent: 118, opacity: 0, duration: 0.95, stagger: 0.12 })
        .from("[data-hero-fade]", { y: 26, opacity: 0, duration: 0.8, stagger: 0.1 }, "-=0.55")
        .from("[data-hero-card]", { y: 40, opacity: 0, rotate: 1.6, duration: 1, ease: "power2.out" }, "-=0.7");

      gsap.to("[data-parallax='slow']", {
        yPercent: 22,
        rotate: 16,
        ease: "none",
        scrollTrigger: { trigger: "[data-hero]", start: "top top", end: "bottom top", scrub: true },
      });
      gsap.to("[data-parallax='fast']", {
        yPercent: 42,
        ease: "none",
        scrollTrigger: { trigger: "[data-hero]", start: "top top", end: "bottom top", scrub: true },
      });

      /* Headline / eyebrow reveals for each section, one at a time. */
      q("[data-reveal]").forEach((el) => {
        gsap.from(el, {
          y: 34,
          opacity: 0,
          duration: 0.85,
          ease: "power3.out",
          scrollTrigger: { trigger: el, start: "top 90%", once: true },
        });
      });

      /* Card grids settle in sequence. */
      q("[data-reveal-group]").forEach((group) => {
        const kids = Array.from(group.children);
        if (!kids.length) return;
        gsap.from(kids, {
          y: 44,
          opacity: 0,
          rotate: (i) => (i % 2 ? 0.9 : -0.9),
          duration: 0.8,
          stagger: { each: 0.07, from: "start" },
          ease: "power3.out",
          scrollTrigger: { trigger: group, start: "top 85%", once: true },
        });
      });

      /* Dashed connector between the three steps draws itself. */
      q("[data-connector]").forEach((line) => {
        gsap.from(line, {
          scaleX: 0,
          transformOrigin: "left center",
          duration: 1.2,
          ease: "power2.inOut",
          scrollTrigger: { trigger: line, start: "top 92%", once: true },
        });
      });

      /* Words in the closing statement rise into place. */
      q("[data-word]").forEach((word) => {
        gsap.from(word, {
          yPercent: 110,
          opacity: 0,
          duration: 0.8,
          ease: "power3.out",
          scrollTrigger: { trigger: word, start: "top 95%", once: true },
        });
      });

      /* Section blocks get a subtle drift for depth. */
      q("[data-drift]").forEach((el) => {
        gsap.to(el, {
          yPercent: -6,
          ease: "none",
          scrollTrigger: { trigger: el, start: "top bottom", end: "bottom top", scrub: true },
        });
      });
    });

    const refresh = () => ScrollTrigger.refresh();
    window.addEventListener("load", refresh);
    document.fonts?.ready.then(refresh).catch(() => {});

    return () => {
      window.removeEventListener("load", refresh);
      mm.revert();
    };
  }, []);

  return null;
}
