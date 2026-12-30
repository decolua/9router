"use client";

import { useEffect, useState } from "react";
import { GoogleAnalytics } from "@next/third-parties/google";

const IDLE_TIMEOUT_MS = 4000;
const FALLBACK_DELAY_MS = 2500;

// Load analytics only once the browser is idle.
export default function DeferredGoogleAnalytics({ gaId }) {
  const [ready, setReady] = useState(false);

  useEffect(() => {
    if ("requestIdleCallback" in window) {
      const id = window.requestIdleCallback(() => setReady(true), { timeout: IDLE_TIMEOUT_MS });
      return () => window.cancelIdleCallback(id);
    }
    const timer = setTimeout(() => setReady(true), FALLBACK_DELAY_MS);
    return () => clearTimeout(timer);
  }, []);

  if (!ready || !gaId) return null;
  return <GoogleAnalytics gaId={gaId} />;
}
