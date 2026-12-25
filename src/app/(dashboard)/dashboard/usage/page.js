"use client";

import { Suspense, useState, useEffect } from "react";
import { useSearchParams } from "next/navigation";
import { CardSkeleton } from "@/shared/components";
import ApiKeyDashboard from "@/shared/components/ApiKeyDashboard";
import UsageConsole from "./components/UsageConsole";
import useSessionStore from "@/store/sessionStore";

const PERIODS = ["today", "24h", "7d", "30d", "60d", "all"];

export default function UsagePage() {
  return (
    <Suspense fallback={<CardSkeleton />}>
      <UsageContent />
    </Suspense>
  );
}

function UsageContent() {
  const searchParams = useSearchParams();
  const [apiKeyLogin, setApiKeyLogin] = useState(false);
  const sessionRole = useSessionStore((state) => state.role);
  const keySession = apiKeyLogin || sessionRole === "apikey";

  useEffect(() => {
    let alive = true;
    fetch("/api/auth/status", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (alive) setApiKeyLogin(!!d?.isApiKeyLogin); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  const periodParam = searchParams.get("period");
  const [periodLocal, setPeriodLocal] = useState(PERIODS.includes(periodParam) ? periodParam : "today");
  const period = PERIODS.includes(periodParam) ? periodParam : periodLocal;
  const setPeriod = (value) => setPeriodLocal(value);

  if (keySession) {
    return <ApiKeyDashboard />;
  }
  return <UsageConsole period={period} setPeriod={setPeriod} />;
}
