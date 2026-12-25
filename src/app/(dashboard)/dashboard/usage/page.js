"use client";

import { Suspense, useState, useEffect } from "react";
import { useSearchParams, useRouter } from "next/navigation";
import { RequestLogger, CardSkeleton, SegmentedControl } from "@/shared/components";
import UsageStats from "@/shared/components/UsageStats";
import ApiKeyDashboard from "@/shared/components/ApiKeyDashboard";
import RequestDetailsTab from "./components/RequestDetailsTab";
import InsightsTab from "./components/InsightsTab";
import ErrorClassificationTab from "./components/ErrorClassificationTab";
import ModelLeaderboardTab from "./components/ModelLeaderboardTab";
import TokenSavingsTab from "./components/TokenSavingsTab";
import useSessionStore from "@/store/sessionStore";

const PERIODS = [
  { value: "today", label: "Today" },
  { value: "24h", label: "24h" },
  { value: "7d", label: "7D" },
  { value: "30d", label: "30D" },
  { value: "60d", label: "60D" },
  { value: "all", label: "All" },
];

export default function UsagePage() {
  return (
    <Suspense fallback={<CardSkeleton />}>
      <UsageContent />
    </Suspense>
  );
}

function UsageContent() {
  const searchParams = useSearchParams();
  const router = useRouter();

  const [period, setPeriod] = useState("today");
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

  const tabFromUrl = searchParams.get("tab");
  const allowedTabs = keySession ? ["overview"] : ["overview", "logs", "details", "errors", "leaderboard", "savings", "insights"];
  const activeTab = tabFromUrl && allowedTabs.includes(tabFromUrl) ? tabFromUrl : "overview";

  if (keySession) {
    return (
      <Suspense fallback={<CardSkeleton />}>
        <ApiKeyDashboard />
      </Suspense>
    );
  }

  const handleTabChange = (value) => {
    if (value === activeTab) return;
    const params = new URLSearchParams(searchParams);
    params.set("tab", value);
    router.push(`/dashboard/usage?${params.toString()}`, { scroll: false });
  };

  return (
    <div className={`grid min-w-0 grid-cols-1 gap-6 px-1 sm:px-0 ${keySession ? "" : "lg:grid-cols-[220px_minmax(0,1fr)]"}`}>
      {!keySession && (
      <aside className="min-w-0">
        <SegmentedControl
          options={[
            { value: "overview", label: "Overview", icon: "dashboard" },
            { value: "logs", label: "Logs", icon: "receipt_long" },
            { value: "details", label: "Details", icon: "tune" },
            { value: "errors", label: "Errors", icon: "error" },
            { value: "leaderboard", label: "Leaderboard", icon: "leaderboard" },
            { value: "savings", label: "Savings", icon: "savings" },
            { value: "insights", label: "Insights", icon: "insights" },
          ]}
          value={activeTab}
          onChange={handleTabChange}
          orientation="vertical"
          label="Usage views"
          className="w-full sm:sticky sm:top-0"
        />
      </aside>
      )}

      <main className="flex min-w-0 flex-col gap-6">
        {(activeTab === "overview" || activeTab === "errors" || activeTab === "leaderboard" || activeTab === "savings") && (
          <div className="w-full">
            <SegmentedControl
              options={PERIODS}
              value={period}
              onChange={setPeriod}
              size="sm"
              fill
              label="Reporting period"
            />
          </div>
        )}

      {activeTab === "overview" && (
        <Suspense fallback={<CardSkeleton />}>
          <UsageStats period={period} setPeriod={setPeriod} hidePeriodSelector />
        </Suspense>
      )}
      {activeTab === "logs" && <RequestLogger />}
      {activeTab === "details" && <RequestDetailsTab />}
      {activeTab === "errors" && <ErrorClassificationTab period={period} />}
      {activeTab === "leaderboard" && <ModelLeaderboardTab period={period} />}
      {activeTab === "savings" && <TokenSavingsTab period={period} />}
      {activeTab === "insights" && <InsightsTab />}
      </main>
    </div>
  );
}
