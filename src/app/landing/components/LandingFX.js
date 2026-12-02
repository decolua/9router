"use client";

import { useEffect } from "react";

/**
 * Decorative layer for the marketing page.
 * - three drifting aurora blobs
 * - a soft spotlight that trails the pointer (rAF-lerped, no layout thrash)
 * - fine grain overlay
 * - 3D tilt for any element carrying data-tilt
 * Nothing here renders text, so it can never hurt contrast.
 */
export default function LandingFX() {
  useEffect(() => {
    const root = document.documentElement;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    let targetX = 50;
    let targetY = 18;
    let curX = 50;
    let curY = 18;
    let raf = 0;

    const onMove = (e) => {
      const w = window.innerWidth || 1;
      const h = window.innerHeight || 1;
      targetX = (e.clientX / w) * 100;
      targetY = (e.clientY / h) * 100;
      if (!raf) raf = requestAnimationFrame(tick);
    };

    const tick = () => {
      curX += (targetX - curX) * 0.1;
      curY += (targetY - curY) * 0.1;
      root.style.setProperty("--lg-x", curX.toFixed(2) + "%");
      root.style.setProperty("--lg-y", curY.toFixed(2) + "%");
      if (Math.abs(targetX - curX) > 0.15 || Math.abs(targetY - curY) > 0.15) {
        raf = requestAnimationFrame(tick);
      } else {
        raf = 0;
      }
    };

    // 3D tilt: pointer inside a [data-tilt] block tips it toward the cursor.
    const onTilt = (e) => {
      const el = e.target.closest?.("[data-tilt]");
      if (!el) return;
      const r = el.getBoundingClientRect();
      const px = (e.clientX - r.left) / r.width - 0.5;
      const py = (e.clientY - r.top) / r.height - 0.5;
      el.style.transform = `perspective(1100px) rotateY(${(px * 7).toFixed(2)}deg) rotateX(${(-py * 7).toFixed(2)}deg) translateZ(0)`;
    };
    const clearTilt = (e) => {
      const el = e.target.closest?.("[data-tilt]");
      if (el) el.style.transform = "perspective(1100px) rotateY(0deg) rotateX(0deg)";
    };

    if (!reduce) {
      window.addEventListener("pointermove", onMove, { passive: true });
      window.addEventListener("pointermove", onTilt, { passive: true });
      window.addEventListener("pointerleave", clearTilt, { passive: true });
    }

    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointermove", onTilt);
      window.removeEventListener("pointerleave", clearTilt);
      if (raf) cancelAnimationFrame(raf);
    };
  }, []);

  return (
    <>
      <div className="lg-aurora" aria-hidden="true">
        <span className="a1" />
        <span className="a2" />
        <span className="a3" />
      </div>
      <div className="lg-spot" aria-hidden="true" />
      <div className="lg-grain" aria-hidden="true" />
    </>
  );
}
