"use client";

import { useEffect } from "react";
import { usePathname } from "next/navigation";
import Link from "next/link";
import { useNotificationStore } from "@/store/notificationStore";
import { APP_CONFIG } from "@/shared/constants/config";
import Header from "../Header";
import WelcomeModal from "../WelcomeModal";
import UpdateBanner from "../UpdateBanner";
import DialogHost from "../DialogHost";
import PageTips from "../PageTips";

function getToastStyle(type) {
  if (type === "success") {
    return {
      wrapper: "border-green-500/30 bg-green-500/10 text-green-600 dark:text-green-400",
      icon: "task_alt",
    };
  }
  if (type === "error") {
    return {
      wrapper: "border-red-500/30 bg-red-500/10 text-red-600 dark:text-red-400",
      icon: "report",
    };
  }
  if (type === "warning") {
    return {
      wrapper: "border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400",
      icon: "warning_amber",
    };
  }
  return {
    wrapper: "border-blue-500/30 bg-blue-500/10 text-blue-600 dark:text-blue-400",
    icon: "announcement",
  };
}

export default function DashboardLayout({ children }) {
  const pathname = usePathname();
  const notifications = useNotificationStore((state) => state.notifications);
  const removeNotification = useNotificationStore((state) => state.removeNotification);
  const isChat = pathname === "/dashboard/basic-chat";

  // Expose the active menu on <html data-page="…"> so stylesheets can target a
  // page without every route repeating a wrapper class.
  useEffect(() => {
    if (typeof document === "undefined") return undefined;
    const seg = (pathname || "/dashboard").split("/").filter(Boolean);
    const page = seg[1] || "home";
    document.documentElement.dataset.page = page;
    return () => {
      delete document.documentElement.dataset.page;
    };
  }, [pathname]);

  // Preload heavy usage charts in background when browser is idle
  useEffect(() => {
    const preload = () => {
      import("@/shared/components/UsageStats").catch(() => {});
      import("@/app/(dashboard)/dashboard/usage/components/UsageChart").catch(() => {});
      import("@/app/(dashboard)/dashboard/usage/components/ProviderBarChart").catch(() => {});
      import("@/app/(dashboard)/dashboard/usage/components/TopModelsChart").catch(() => {});
    };
    if (typeof window !== "undefined") {
      if ("requestIdleCallback" in window) {
        const id = window.requestIdleCallback(preload, { timeout: 4000 });
        return () => window.cancelIdleCallback(id);
      }
      const timer = setTimeout(preload, 2500);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, []);

  return (
    <div className="neo-shell flex h-screen w-full flex-col overflow-hidden bg-bg">
      <div className="fixed top-4 right-4 z-[80] flex w-[min(92vw,380px)] flex-col gap-2">
        {notifications.map((n) => {
          const style = getToastStyle(n.type);
          return (
            <div
              key={n.id}
              className={`slide-in-right rounded-[12px] border px-3.5 py-2.5 shadow-[var(--shadow-elev)]  ${style.wrapper}`}
            >
              <div className="flex items-start gap-2">
                <span className="material-symbols-outlined text-[18px] leading-5 shrink-0 mt-0.5">{style.icon}</span>
                <div className="min-w-0 flex-1">
                  {n.title ? <p className="text-xs font-semibold mb-0.5">{n.title}</p> : null}
                  <p className="text-xs whitespace-pre-wrap break-words">{n.message}</p>
                </div>
                {n.dismissible ? (
                  <button
                    type="button"
                    onClick={() => removeNotification(n.id)}
                    className="text-current/70 hover:text-current"
                    aria-label="Dismiss notification"
                  >
                    <span className="material-symbols-outlined text-[16px]">cancel</span>
                  </button>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
      <WelcomeModal />
      <DialogHost />

      <Header />

      <main className="neo-canvas order-2 flex flex-col flex-1 min-h-0 min-w-0 relative transition-colors duration-300 isolate">
        <div className="landing-grid absolute inset-0 pointer-events-none -z-10" aria-hidden="true" />
        <div className={`flex-1 overflow-y-auto custom-scrollbar ${isChat ? "" : "px-3 sm:px-5 lg:px-8 pt-4 pb-8"} ${isChat ? "flex flex-col overflow-hidden" : ""}`}>
          <div className={`${isChat ? "flex-1 w-full h-full flex flex-col" : "mx-auto w-full max-w-[88rem]"}`}>
            {isChat ? null : <UpdateBanner />}
            {children}
          </div>
          {isChat ? null : (
            <footer className="page-foot">
              <span>
                {APP_CONFIG.name} <b>v{APP_CONFIG.release}</b> · self-hosted routing control plane
              </span>
              <span className="page-foot-links">
                <Link href="/dashboard/changelog">Changelog</Link>
                <Link href="/dashboard/endpoint">Endpoint</Link>
                <Link href="/dashboard/profile">Settings</Link>
                <a href="https://github.com/serenhope/9router" target="_blank" rel="noopener noreferrer">GitHub</a>
              </span>
            </footer>
          )}
        </div>
      </main>

      <PageTips />
    </div>
  );
}
