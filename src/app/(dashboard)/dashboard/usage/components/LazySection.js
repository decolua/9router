"use client";

import { useEffect, useRef, useState } from "react";

// Mounts heavy sections only when they approach the viewport. Uses the nearest
// scroll container (the dashboard scrolls an inner div, not window) so every
// merged Usage section loads reliably on scroll.
export default function LazySection({ id, title, hint, children }) {
  const ref = useRef(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el || visible) return undefined;
    const scroller = el.closest(".overflow-y-auto") || window;
    const check = () => {
      const r = el.getBoundingClientRect();
      const bottom = scroller === window ? window.innerHeight : scroller.getBoundingClientRect().bottom;
      if (r.top < bottom + 360) {
        setVisible(true);
        return true;
      }
      return false;
    };
    if (check()) return undefined;
    scroller.addEventListener("scroll", check, { passive: true });
    return () => scroller.removeEventListener("scroll", check);
  }, [visible]);

  return (
    <section id={id} ref={ref} className="uc-section">
      <header className="uc-section-head">
        <h2>{title}</h2>
        {hint && <p>{hint}</p>}
      </header>
      <div className="uc-section-body">
        {visible ? children : <div className="uc-placeholder">Loading section</div>}
      </div>
    </section>
  );
}
