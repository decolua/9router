"use client";

import { useTheme } from "@/shared/hooks/useTheme";
import { cn } from "@/shared/utils/cn";

export default function ThemeToggle({ className, variant = "default" }) {
  const { isDark, toggleTheme } = useTheme();

  const variants = {
    default: cn(
      "flex items-center justify-center size-8 rounded-full",
      "text-text-muted hover:text-text-main",
      "hover:bg-white/45 dark:hover:bg-white/8 transition-colors"
    ),
    card: cn(
      "flex items-center justify-center size-11 rounded-full",
      "lg-glass lg-interactive",
      "text-text-muted hover:text-brand-600",
      "group"
    ),
  };

  return (
    <button
      type="button"
      onClick={toggleTheme}
      className={cn(variants[variant], className)}
      aria-label={`Switch to ${isDark ? "light" : "dark"} mode`}
      title={`Switch to ${isDark ? "light" : "dark"} mode`}
    >
      <span
        className={cn(
          "material-symbols-outlined",
          variant === "card" && "transition-transform duration-300 group-hover:rotate-12"
        )}
        style={{ fontSize: "18px" }}
      >
        {isDark ? "light_mode" : "dark_mode"}
      </span>
    </button>
  );
}
