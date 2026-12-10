"use client";

import { create } from "zustand";

const THEME_ID = "materialyou";
export const THEME_IDS = [THEME_ID];

function normalize() {
  return THEME_ID;
}

const useThemeStore = create((set) => ({
  theme: THEME_ID,
  canChangeTheme: false,
  hydrated: true,

  /** Called by ThemeProvider / shell; the site-wide theme is locked. */
  setServerTheme: (_theme, _canChange = false) => {
    set({ theme: THEME_ID, canChangeTheme: false, hydrated: true });
    applyTheme(THEME_ID);
  },

  /** Material You (M3) is the single locked site-wide visual system. */
  setTheme: async () => {
    set({ theme: THEME_ID });
    applyTheme(THEME_ID);
    return true;
  },

  toggleTheme: () => {
    applyTheme(THEME_ID);
    return THEME_ID;
  },
}));

export function applyTheme(_theme = THEME_ID) {
  if (typeof window === "undefined") return;
  const root = document.documentElement;
  root.classList.remove("glass", "brutalist", "neobrutalism");
  root.classList.add(THEME_ID);
  // paper palette: keep the document on the light scheme
  root.classList.remove("dark");
  root.style.colorScheme = "light";
}

export default useThemeStore;
