"use client";

import { useEffect, useReducer, useRef } from "react";
import { usePathname } from "next/navigation";
import { getCurrentLocale, initRuntimeI18n, onLocaleChange, reloadTranslations } from "./runtime";
import { getPreferredLocale } from "./preference";
import "./persian.css";

function syncDocumentLocale(locale) {
  const root = document.documentElement;
  if (locale === "fa") root.dir = "rtl";
  else if (root.lang === "fa") root.removeAttribute("dir");
  root.lang = locale;
}

export function RuntimeI18nProvider({ children }) {
  const pathname = usePathname();
  const lastPathRef = useRef(pathname);
  // Re-render once translations land and whenever the locale changes, so
  // translate() calls inside components pick up the loaded dictionary.
  const [, rerender] = useReducer((n) => n + 1, 0);

  useEffect(() => {
    let active = true;
    initRuntimeI18n().then(() => {
      if (active) rerender();
    }).catch(() => {});
    syncDocumentLocale(getPreferredLocale());
    const unsubscribe = onLocaleChange(() => {
      syncDocumentLocale(getCurrentLocale());
      if (active) rerender();
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  // Re-process DOM when route changes (the initial scan is done by initRuntimeI18n)
  useEffect(() => {
    if (!pathname || lastPathRef.current === pathname) return;
    lastPathRef.current = pathname;
    if (getPreferredLocale() === "en") return;

    let raf2;
    // Double RAF to ensure React has committed changes to DOM
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        reloadTranslations();
      });
    });
    return () => {
      cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
    };
  }, [pathname]);

  return <>{children}</>;
}
