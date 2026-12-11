"use client";

import { useEffect, useReducer } from "react";
import { usePathname } from "next/navigation";
import { initRuntimeI18n, onLocaleChange, reloadTranslations } from "./runtime";
import { getPreferredLocale } from "./preference";

export function RuntimeI18nProvider({ children }) {
  const pathname = usePathname();
  // Re-render once translations land and whenever the locale changes, so
  // translate() calls inside components pick up the loaded dictionary.
  const [, rerender] = useReducer((n) => n + 1, 0);

  useEffect(() => {
    let active = true;
    initRuntimeI18n().then(() => {
      if (active) rerender();
    }).catch(() => {});
    document.documentElement.lang = getPreferredLocale();
    const unsubscribe = onLocaleChange(() => {
      if (active) rerender();
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  // Re-process DOM when route changes
  useEffect(() => {
    if (pathname) {
      // Double RAF to ensure React has committed changes to DOM
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          reloadTranslations();
        });
      });
    }
  }, [pathname]);

  return <>{children}</>;
}
