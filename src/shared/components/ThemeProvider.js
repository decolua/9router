"use client";

import { useEffect } from "react";
import useThemeStore, { applyTheme } from "@/store/themeStore";

export function ThemeProvider({ children }) {
  const setServerTheme = useThemeStore((state) => state.setServerTheme);

  useEffect(() => {
    // Reassert the single site-wide Material You system after hydration.
    applyTheme("materialyou");
    setServerTheme("materialyou", false);
  }, [setServerTheme]);

  return <>{children}</>;
}
