"use client";

import { useState, useEffect, useMemo } from "react";
import { Card, Badge } from "@/shared/components";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";

const CATEGORIES = [
  { id: "all", label: "All Limits", icon: "tune" },
  { id: "workers", label: "Workers Compute", icon: "memory" },
  { id: "d1", label: "D1 Database", icon: "database" },
  { id: "kv", label: "Workers KV", icon: "folder_zip" },
  { id: "network", label: "Network & Timeouts", icon: "lan" },
  { id: "pages", label: "Pages & Assets", icon: "web" },
  { id: "ai", label: "Workers AI & Vectorize", icon: "smart_toy" },
];

const LIMITS_DATA = [
  // Workers Compute
  {
    category: "workers",
    categoryLabel: "Workers Compute",
    name: "Daily Requests / Invocations",
    icon: "swap_horiz",
    free: "100,000 req / day",
    paid: "10,000,000 / mo included (+ $0.30 / 1M)",
    impact: "Resets daily at 00:00 UTC. Incoming proxy requests count as 1 invocation.",
    tip: "A single user or team with <100k API queries/day fits 100% in Cloudflare Free tier.",
    freeSafe: true,
  },
  {
    category: "workers",
    categoryLabel: "Workers Compute",
    name: "CPU Time per Request",
    icon: "timer",
    free: "10 ms CPU time",
    paid: "Up to 30,000 ms (30s) CPU time",
    impact: "Waiting on upstream LLM API network I/O does NOT count against CPU time.",
    tip: "Since 9Router forwards streams via I/O, 10ms CPU time is usually plenty for routing.",
    freeSafe: true,
  },
  {
    category: "workers",
    categoryLabel: "Workers Compute",
    name: "Wall-Clock Request Timeout",
    icon: "hourglass_empty",
    free: "100 seconds (HTTP proxy)",
    paid: "100s (HTTP) / 15 min (Cron / Queues)",
    impact: "Hard Cloudflare proxy timeout (HTTP 524). Non-streaming requests abort after 100s.",
    tip: "CRITICAL: Always use SSE streaming (stream: true) for long reasoning models (o1, Claude Thinking).",
    freeSafe: false,
    warning: true,
  },
  {
    category: "workers",
    categoryLabel: "Workers Compute",
    name: "Subrequests (Outbound fetch)",
    icon: "call_split",
    free: "50 per request",
    paid: "1,000 per request",
    impact: "Number of external fetch() calls a single Worker request can make.",
    tip: "More than enough for single proxy calls and combo fallback chains.",
    freeSafe: true,
  },
  {
    category: "workers",
    categoryLabel: "Workers Compute",
    name: "Worker Memory Limit",
    icon: "memory",
    free: "128 MB",
    paid: "128 MB default (up to 512 MB / 1 GB on Enterprise)",
    impact: "V8 isolate RAM ceiling during execution.",
    tip: "Sufficient for 9Router routing, headers transformation, and stream piping.",
    freeSafe: true,
  },
  {
    category: "workers",
    categoryLabel: "Workers Compute",
    name: "Script / Bundle Size",
    icon: "inventory_2",
    free: "1 MB compressed (3 MB uncompressed)",
    paid: "10 MB compressed (20 MB uncompressed)",
    impact: "Worker binary deploy limit. OpenNext Next.js server bundle can exceed 3 MB.",
    tip: "If build exceeds 3 MB uncompressed, Workers Paid ($5/mo) is recommended.",
    freeSafe: false,
  },
  {
    category: "workers",
    categoryLabel: "Workers Compute",
    name: "Concurrent Invocations / Burst",
    icon: "speed",
    free: "1,000 req / min per IP",
    paid: "Elastic scale on demand",
    impact: "Prevents DDoS and rate storms at Cloudflare edge.",
    tip: "Normal CLI tools (Cursor, Claude Code, Cline) rarely exceed 100 req/min.",
    freeSafe: true,
  },
  {
    category: "workers",
    categoryLabel: "Workers Compute",
    name: "Environment Variables & Secrets",
    icon: "key",
    free: "128 per worker (1 KB / secret)",
    paid: "128 per worker (1 KB / secret)",
    impact: "Used for JWT_SECRET, INITIAL_PASSWORD, DATA_DIR, etc.",
    tip: "Total secret store limit is 5 KB per worker.",
    freeSafe: true,
  },
  {
    category: "workers",
    categoryLabel: "Workers Compute",
    name: "Cron Triggers",
    icon: "schedule",
    free: "3 triggers per account",
    paid: "Unlimited triggers",
    impact: "Scheduled tasks running at designated intervals.",
    tip: "Used for background quota pinging and provider health rankings.",
    freeSafe: true,
  },
  // D1 Database
  {
    category: "d1",
    categoryLabel: "D1 Database",
    name: "Storage Capacity",
    icon: "storage",
    free: "500 MB total (up to 10 DBs)",
    paid: "50 GB per DB (up to 50,000 DBs)",
    impact: "Stores 9Router settings, provider credentials, and request logs.",
    tip: "500 MB can store over 500,000 detailed request log entries.",
    freeSafe: true,
  },
  {
    category: "d1",
    categoryLabel: "D1 Database",
    name: "Daily / Monthly Rows Read",
    icon: "visibility",
    free: "5,000,000 rows / day",
    paid: "25,000,000,000 (25 Billion) / mo (+ $0.001 / 1M)",
    impact: "Querying provider keys, active configs, combos, and usage history.",
    tip: "5 million rows/day supports huge query traffic without cost.",
    freeSafe: true,
  },
  {
    category: "d1",
    categoryLabel: "D1 Database",
    name: "Daily / Monthly Rows Written",
    icon: "edit_note",
    free: "100,000 rows / day",
    paid: "50,000,000 (50 Million) / mo (+ $1.00 / 1M)",
    impact: "Writing request history logs and quota updates.",
    tip: "If ENABLE_REQUEST_LOGS: true, 1 request = 1 row write. Free covers 100k req/day.",
    freeSafe: true,
  },
  {
    category: "d1",
    categoryLabel: "D1 Database",
    name: "Max Query Execution Time",
    icon: "pace",
    free: "30 seconds",
    paid: "30 seconds",
    impact: "Timeout for a single SQL statement or batch execution.",
    tip: "9Router SQL queries execute in under 5ms on SQLite edge engine.",
    freeSafe: true,
  },
  {
    category: "d1",
    categoryLabel: "D1 Database",
    name: "Max Query Payload Size",
    icon: "data_object",
    free: "1 MB SQL string",
    paid: "1 MB SQL string",
    impact: "Maximum size of a single SQL query string.",
    tip: "Large batches are automatically split to stay well below 1 MB.",
    freeSafe: true,
  },
  {
    category: "d1",
    categoryLabel: "D1 Database",
    name: "Bound Parameters per Statement",
    icon: "format_list_numbered",
    free: "100 parameters",
    paid: "100 parameters",
    impact: "Maximum placeholders (?1, ?2) in prepared statements.",
    tip: "9Router query builders adhere strictly to <=100 parameter chunks.",
    freeSafe: true,
  },
  {
    category: "d1",
    categoryLabel: "D1 Database",
    name: "Database Write Concurrency",
    icon: "lock_clock",
    free: "Sequential writes per DB",
    paid: "Sequential writes per DB",
    impact: "D1 serializes writes on the primary edge instance while reads scale globally.",
    tip: "Read replication is instant; write transactions queue gracefully.",
    freeSafe: true,
  },

  // Workers KV
  {
    category: "kv",
    categoryLabel: "Workers KV",
    name: "Read Operations",
    icon: "file_open",
    free: "100,000 reads / day",
    paid: "10,000,000 / mo included (+ $0.50 / 1M)",
    impact: "Fast edge-cached lookups for config and token metadata.",
    tip: "Reads are ultra-fast (~10-15ms) worldwide.",
    freeSafe: true,
  },
  {
    category: "kv",
    categoryLabel: "Workers KV",
    name: "Write Operations",
    icon: "save",
    free: "1,000 writes / day",
    paid: "1,000,000 / mo included (+ $5.00 / 1M)",
    impact: "Updating key-value records and token saver state.",
    tip: "Notice: 1,000 writes/day on Free tier. Use D1 for high-frequency logs instead of KV.",
    freeSafe: false,
  },
  {
    category: "kv",
    categoryLabel: "Workers KV",
    name: "Delete & List Operations",
    icon: "delete_sweep",
    free: "1,000 deletes / lists per day",
    paid: "1,000,000 / mo included (+ $5.00 / 1M)",
    impact: "Housekeeping and cache invalidation.",
    tip: "Ample for normal cache purging and key eviction.",
    freeSafe: true,
  },
  {
    category: "kv",
    categoryLabel: "Workers KV",
    name: "Storage Capacity",
    icon: "dns",
    free: "1 GB total",
    paid: "1 GB included (+ $0.50 / GB-month)",
    impact: "Total size of all keys and values in the namespace.",
    tip: "Generous for key-value settings and provider manifests.",
    freeSafe: true,
  },
  {
    category: "kv",
    categoryLabel: "Workers KV",
    name: "Max Value & Key Sizes",
    icon: "straighten",
    free: "Value: 25 MB | Key: 512 B",
    paid: "Value: 25 MB | Key: 512 B",
    impact: "Per-item maximum limit. Metadata max 1 KB.",
    tip: "JSON configs and token saver dictionaries easily fit in 25 MB.",
    freeSafe: true,
  },
  {
    category: "kv",
    categoryLabel: "Workers KV",
    name: "Consistency Propagation",
    icon: "sync",
    free: "~60 seconds globally",
    paid: "~60 seconds globally",
    impact: "KV is eventually consistent across 300+ edge data centers.",
    tip: "For instant strongly-consistent read-after-write, 9Router uses D1 database.",
    freeSafe: true,
  },
  // Network & Timeouts
  {
    category: "network",
    categoryLabel: "Network & Timeouts",
    name: "Edge Proxy Timeout (Error 524)",
    icon: "report_problem",
    free: "100 seconds",
    paid: "100 seconds (Enterprise custom)",
    impact: "Cloudflare proxy cuts the HTTP connection if no bytes sent for 100 seconds.",
    tip: "CRITICAL: Use Server-Sent Events (SSE) streaming. Chunks sent every few seconds keep connection alive.",
    freeSafe: false,
    warning: true,
  },
  {
    category: "network",
    categoryLabel: "Network & Timeouts",
    name: "Max Request Body (Upload)",
    icon: "upload_file",
    free: "100 MB (Free / Pro)",
    paid: "200 MB (Business) / 500 MB+ (Enterprise)",
    impact: "Max payload size for incoming POST requests (audio files, large prompt images).",
    tip: "100 MB is plenty for multimodal images and audio transcripts in 9Router.",
    freeSafe: true,
  },
  {
    category: "network",
    categoryLabel: "Network & Timeouts",
    name: "Max Response Body",
    icon: "download",
    free: "Unlimited (Streaming)",
    paid: "Unlimited (Streaming)",
    impact: "Chunked transfer streaming has no fixed size ceiling.",
    tip: "Enables large file generation and multi-minute streaming answers.",
    freeSafe: true,
  },
  {
    category: "network",
    categoryLabel: "Network & Timeouts",
    name: "Max URL Length",
    icon: "link",
    free: "16 KB (16,384 bytes)",
    paid: "16 KB (16,384 bytes)",
    impact: "Total request URL and query string length.",
    tip: "Standard REST & API query parameters comfortably fit in 16 KB.",
    freeSafe: true,
  },
  {
    category: "network",
    categoryLabel: "Network & Timeouts",
    name: "Max HTTP Headers Size",
    icon: "view_headline",
    free: "32 KB total",
    paid: "32 KB total",
    impact: "Combined request and response headers ceiling.",
    tip: "Large bearer tokens or authorization cookies must stay under 32 KB.",
    freeSafe: true,
  },
  {
    category: "network",
    categoryLabel: "Network & Timeouts",
    name: "WebSocket Connections",
    icon: "cable",
    free: "200 concurrent connections",
    paid: "Up to 32,768 (Durable Objects)",
    impact: "Live interactive sockets for console logs and bidirectional streaming.",
    tip: "Ample for personal or team 9Router real-time dashboards.",
    freeSafe: true,
  },

  // Pages & Assets
  {
    category: "pages",
    categoryLabel: "Pages & Assets",
    name: "Bandwidth & Data Transfer",
    icon: "cloud_done",
    free: "Unlimited (Zero egress fees)",
    paid: "Unlimited (Zero egress fees)",
    impact: "No surprise egress charges when proxying gigabytes of data.",
    tip: "One of Cloudflares best superpowers compared to AWS / GCP egress fees.",
    freeSafe: true,
  },
  {
    category: "pages",
    categoryLabel: "Pages & Assets",
    name: "Deployments per Project",
    icon: "rocket_launch",
    free: "Unlimited (up to 20,000 retained)",
    paid: "Unlimited (up to 20,000 retained)",
    impact: "Full preview and rollback capabilities for each Git push.",
    tip: "Every branch commit can create an instant preview deployment.",
    freeSafe: true,
  },
  {
    category: "pages",
    categoryLabel: "Pages & Assets",
    name: "Concurrent CI/CD Builds",
    icon: "build",
    free: "1 build at a time",
    paid: "5 builds at a time",
    impact: "Automated build queue concurrency in Cloudflare Pages dashboard.",
    tip: "Queue delay is brief (~1-2 minutes).",
    freeSafe: true,
  },
  {
    category: "pages",
    categoryLabel: "Pages & Assets",
    name: "Monthly Build Minutes",
    icon: "timer",
    free: "500 minutes / month",
    paid: "5,000 minutes / month",
    impact: "CI build machine execution time.",
    tip: "OpenNext builds take ~2 mins, meaning 250+ free monthly builds.",
    freeSafe: true,
  },
  {
    category: "pages",
    categoryLabel: "Pages & Assets",
    name: "Static Asset File Size",
    icon: "attachment",
    free: "Max 25 MB per file",
    paid: "Max 25 MB per file",
    impact: "Individual static asset ceiling (JS, CSS, images, icons).",
    tip: "Assets are placed in .open-next/assets and bound via ASSETS.",
    freeSafe: true,
  },
  {
    category: "pages",
    categoryLabel: "Pages & Assets",
    name: "Total Files per Deployment",
    icon: "folder",
    free: "20,000 files",
    paid: "20,000 files",
    impact: "Total files included in single deployment artifact.",
    tip: "9Router frontend includes ~300 files.",
    freeSafe: true,
  },

  // Workers AI & Vectorize
  {
    category: "ai",
    categoryLabel: "Workers AI & Vectorize",
    name: "Workers AI Neurons",
    icon: "psychology",
    free: "10,000 neurons / day",
    paid: "$0.011 per 1,000 neurons",
    impact: "Running embedded LLMs directly inside Cloudflare (Llama, Gemma, Mistral).",
    tip: "Great for quick free local edge embeddings and intent classification.",
    freeSafe: true,
  },
  {
    category: "ai",
    categoryLabel: "Workers AI & Vectorize",
    name: "Workers AI Rate Limit",
    icon: "bolt",
    free: "100 requests / minute",
    paid: "Custom / higher limit upon request",
    impact: "Per-account rate throttle on Cloudflare-hosted AI models.",
    tip: "External model proxying (OpenAI, Anthropic, Google) is NOT subject to this limit.",
    freeSafe: true,
  },
  {
    category: "ai",
    categoryLabel: "Workers AI & Vectorize",
    name: "Vectorize Dimensions",
    icon: "hub",
    free: "300,000 dimensions stored",
    paid: "10,000,000 dimensions stored",
    impact: "Vector search indexes for RAG embeddings and memory.",
    tip: "Store ~2,000 1536-dim vectors or ~4,000 768-dim embeddings for free.",
    freeSafe: true,
  },
];

export default function CloudflareLimitsPage() {
  const [status, setStatus] = useState(null);
  const [loadingStatus, setLoadingStatus] = useState(true);
  const [activeTab, setActiveTab] = useState("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [planFilter, setPlanFilter] = useState("compare"); // "compare" | "free" | "paid"
  const [dailyRequests, setDailyRequests] = useState(25000);
  const { copied, copy } = useCopyToClipboard(2000);

  const DEPLOY_CMD = "npm run deploy";

  useEffect(() => {
    let cancelled = false;
    async function loadStatus() {
      try {
        const res = await fetch("/api/cloudflare/status");
        if (!res.ok) throw new Error("Failed to fetch");
        const data = await res.json();
        if (!cancelled) setStatus(data);
      } catch (err) {
        if (!cancelled) {
          setStatus({
            isCloudflare: false,
            runtime: "Node.js",
            platform: "local",
          });
        }
      } finally {
        if (!cancelled) setLoadingStatus(false);
      }
    }
    loadStatus();
    return () => {
      cancelled = true;
    };
  }, []);

  const filteredLimits = useMemo(() => {
    return LIMITS_DATA.filter((item) => {
      if (activeTab !== "all" && item.category !== activeTab) {
        return false;
      }
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        const matchesName = item.name.toLowerCase().includes(q);
        const matchesImpact = item.impact.toLowerCase().includes(q);
        const matchesTip = item.tip.toLowerCase().includes(q);
        const matchesCategory = item.categoryLabel.toLowerCase().includes(q);
        if (!matchesName && !matchesImpact && !matchesTip && !matchesCategory) {
          return false;
        }
      }
      return true;
    });
  }, [activeTab, searchQuery]);

  const calcWorkersReqPct = Math.min(100, Math.round((dailyRequests / 100000) * 100));
  const calcD1WritesPct = Math.min(100, Math.round((dailyRequests / 100000) * 100));
  const calcD1ReadsPct = Math.min(100, Math.round(((dailyRequests * 2) / 5000000) * 100));
  const isFreePlanEligible = dailyRequests <= 100000;
  const estimatedCost = isFreePlanEligible ? 0 : 5;

  return (
    <div className="space-y-6 max-w-7xl mx-auto pb-12">
      {/* Live Runtime Status Banner */}
      <Card padding="md" className="border-brand-500/30 bg-gradient-to-r from-surface to-brand-500/[0.04]">
        <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
          <div className="flex items-start gap-3.5">
            <div className="p-2.5 rounded-xl bg-brand-500/10 text-brand-600 dark:text-brand-400 shrink-0 mt-0.5">
              <span className="material-symbols-outlined text-[28px]">cloud</span>
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-base font-semibold text-text-main">
                  Cloudflare Edge Quota & Runtime
                </h2>
                {loadingStatus ? (
                  <Badge variant="default" size="sm">Checking runtime...</Badge>
                ) : status?.isCloudflare ? (
                  <Badge variant="success" size="sm" dot>
                    Active on Cloudflare Edge
                  </Badge>
                ) : (
                  <Badge variant="info" size="sm" dot>
                    Local / Node.js Runtime
                  </Badge>
                )}
                {status?.colo && (
                  <Badge variant="primary" size="sm">
                    PoP: {status.colo}
                  </Badge>
                )}
                {status?.country && (
                  <Badge variant="default" size="sm">
                    Region: {status.country}
                  </Badge>
                )}
              </div>
              <p className="text-xs text-text-muted mt-1 leading-relaxed">
                {status?.isCloudflare
                  ? `9Router is actively running on Cloudflare Workers with OpenNext. D1 Database binding: ${status?.bindings?.d1 ? "Connected (9router-db)" : "Not bound"}.`
                  : `Currently running locally in ${status?.runtime || "Node.js"}. This page displays the exact limits, timeouts, and storage quotas for deploying 9Router to Cloudflare Workers and Pages.`}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 self-stretch md:self-auto justify-end shrink-0">
            <button
              onClick={() => copy(DEPLOY_CMD)}
              className="px-3 py-1.5 rounded-lg bg-surface-2 border border-border text-xs font-medium text-text-main hover:bg-surface-3 transition-colors inline-flex items-center gap-1.5 cursor-pointer"
              title="Copy deploy command"
            >
              <span className="material-symbols-outlined text-[15px]">
                {copied ? "check" : "content_copy"}
              </span>
              <span>{copied ? "Copied deploy cmd" : "npm run deploy"}</span>
            </button>
            <a
              href="https://developers.cloudflare.com/workers/platform/limits/"
              target="_blank"
              rel="noreferrer"
              className="px-3 py-1.5 rounded-lg bg-primary text-white text-xs font-semibold hover:bg-primary/90 transition-colors inline-flex items-center gap-1 cursor-pointer"
            >
              <span>Cloudflare Docs</span>
              <span className="material-symbols-outlined text-[14px]">open_in_new</span>
            </a>
          </div>
        </div>
      </Card>

      {/* 4 Key 9Router Architecture Callouts */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="p-4 rounded-xl border border-amber-500/30 bg-amber-500/[0.06] flex flex-col justify-between">
          <div>
            <div className="flex items-center gap-2 text-amber-600 dark:text-amber-400 font-semibold text-xs mb-1.5">
              <span className="material-symbols-outlined text-[18px]">warning</span>
              <span>100s HTTP Timeout (Error 524)</span>
            </div>
            <p className="text-xs text-text-muted leading-relaxed">
              Cloudflare proxy terminates idle HTTP requests after 100 seconds. For deep reasoning models (o1, o3, Claude Thinking), <strong>always enable SSE streaming</strong> to keep connections alive.
            </p>
          </div>
          <div className="mt-3 pt-2 border-t border-amber-500/20 text-[11px] text-amber-600 dark:text-amber-400 font-medium">
            Rule: stream: true for long turns
          </div>
        </div>

        <div className="p-4 rounded-xl border border-blue-500/30 bg-blue-500/[0.06] flex flex-col justify-between">
          <div>
            <div className="flex items-center gap-2 text-blue-600 dark:text-blue-400 font-semibold text-xs mb-1.5">
              <span className="material-symbols-outlined text-[18px]">database</span>
              <span>D1 SQL Database for History</span>
            </div>
            <p className="text-xs text-text-muted leading-relaxed">
              Cloudflare Free tier provides <strong>100,000 writes/day</strong> and <strong>5M reads/day</strong>. With 1 write per logged request, 9Router runs completely free up to 100k requests daily.
            </p>
          </div>
          <div className="mt-3 pt-2 border-t border-blue-500/20 text-[11px] text-blue-600 dark:text-blue-400 font-medium">
            Capacity: 500 MB (500k+ logs)
          </div>
        </div>

        <div className="p-4 rounded-xl border border-purple-500/30 bg-purple-500/[0.06] flex flex-col justify-between">
          <div>
            <div className="flex items-center gap-2 text-purple-600 dark:text-purple-400 font-semibold text-xs mb-1.5">
              <span className="material-symbols-outlined text-[18px]">inventory_2</span>
              <span>Worker Bundle Size (OpenNext)</span>
            </div>
            <p className="text-xs text-text-muted leading-relaxed">
              Cloudflare Free allows 1 MB compressed (3 MB uncompressed). If your Next.js standalone bundle exceeds 3 MB, upgrading to <strong>Workers Paid ($5/mo)</strong> unlocks up to 20 MB.
            </p>
          </div>
          <div className="mt-3 pt-2 border-t border-purple-500/20 text-[11px] text-purple-600 dark:text-purple-400 font-medium">
            Paid limit: 10 MB compressed
          </div>
        </div>

        <div className="p-4 rounded-xl border border-emerald-500/30 bg-emerald-500/[0.06] flex flex-col justify-between">
          <div>
            <div className="flex items-center gap-2 text-emerald-600 dark:text-emerald-400 font-semibold text-xs mb-1.5">
              <span className="material-symbols-outlined text-[18px]">public</span>
              <span>Zero Egress Bandwidth Fees</span>
            </div>
            <p className="text-xs text-text-muted leading-relaxed">
              Unlike AWS, Google Cloud, or Azure, Cloudflare charges <strong>$0 for outbound data egress</strong>. Proxying gigabytes of model completions costs nothing for bandwidth.
            </p>
          </div>
          <div className="mt-3 pt-2 border-t border-emerald-500/20 text-[11px] text-emerald-600 dark:text-emerald-400 font-medium">
            Unlimited Free Bandwidth
          </div>
        </div>
      </div>

      {/* Interactive Usage & Cost Estimator */}
      <Card padding="md">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 mb-4">
          <div>
            <div className="flex items-center gap-2">
              <span className="material-symbols-outlined text-primary text-[20px]">calculate</span>
              <h3 className="font-semibold text-sm text-text-main">
                9Router Traffic & Cost Estimator on Cloudflare
              </h3>
            </div>
            <p className="text-xs text-text-muted mt-0.5">
              Estimate your monthly Cloudflare cost and check if your expected daily AI traffic fits inside the Free plan.
            </p>
          </div>

          <div className="flex items-center gap-3">
            <span className="text-xs text-text-muted">Estimated Cost:</span>
            <span className="text-base font-bold text-primary">
              ${estimatedCost}/month
            </span>
            <Badge variant={isFreePlanEligible ? "success" : "primary"} size="sm">
              {isFreePlanEligible ? "100% Free Plan" : "Workers Paid ($5/mo)"}
            </Badge>
          </div>
        </div>

        <div className="space-y-4">
          <div>
            <div className="flex items-center justify-between text-xs mb-1.5">
              <span className="font-medium text-text-main">
                Expected Daily Requests: <strong className="text-primary font-mono text-sm">{dailyRequests.toLocaleString()} req/day</strong>
              </span>
              <div className="flex items-center gap-1.5">
                {[5000, 25000, 50000, 100000, 250000].map((preset) => (
                  <button
                    key={preset}
                    onClick={() => setDailyRequests(preset)}
                    className={`px-2 py-0.5 rounded text-[11px] font-mono transition-colors cursor-pointer ${
                      dailyRequests === preset
                        ? "bg-primary text-white font-semibold"
                        : "bg-surface-2 text-text-muted hover:text-text-main"
                    }`}
                  >
                    {(preset / 1000)}k
                  </button>
                ))}
              </div>
            </div>
            <input
              type="range"
              min="1000"
              max="300000"
              step="5000"
              value={dailyRequests}
              onChange={(e) => setDailyRequests(Number(e.target.value))}
              className="w-full accent-primary cursor-pointer h-2 bg-surface-2 rounded-lg appearance-none"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2">
            <div className="p-3 rounded-lg bg-surface-2 border border-border-subtle">
              <div className="flex items-center justify-between text-xs mb-1">
                <span className="text-text-muted">Workers Invocations:</span>
                <span className="font-semibold text-text-main font-mono">{calcWorkersReqPct}% of Free</span>
              </div>
              <div className="w-full bg-black/10 dark:bg-white/10 rounded-full h-1.5 overflow-hidden">
                <div
                  className={`h-full rounded-full transition-all ${
                    calcWorkersReqPct > 90 ? "bg-red-500" : calcWorkersReqPct > 70 ? "bg-amber-500" : "bg-primary"
                  }`}
                  style={{ width: `${calcWorkersReqPct}%` }}
                />
              </div>
              <span className="text-[10px] text-text-muted mt-1 block">
                {dailyRequests.toLocaleString()} / 100,000 free per day
              </span>
            </div>

            <div className="p-3 rounded-lg bg-surface-2 border border-border-subtle">
              <div className="flex items-center justify-between text-xs mb-1">
                <span className="text-text-muted">D1 Write Logs:</span>
                <span className="font-semibold text-text-main font-mono">{calcD1WritesPct}% of Free</span>
              </div>
              <div className="w-full bg-black/10 dark:bg-white/10 rounded-full h-1.5 overflow-hidden">
                <div
                  className={`h-full rounded-full transition-all ${
                    calcD1WritesPct > 90 ? "bg-red-500" : calcD1WritesPct > 70 ? "bg-amber-500" : "bg-emerald-500"
                  }`}
                  style={{ width: `${calcD1WritesPct}%` }}
                />
              </div>
              <span className="text-[10px] text-text-muted mt-1 block">
                {dailyRequests.toLocaleString()} / 100,000 free writes/day
              </span>
            </div>

            <div className="p-3 rounded-lg bg-surface-2 border border-border-subtle">
              <div className="flex items-center justify-between text-xs mb-1">
                <span className="text-text-muted">D1 Database Reads:</span>
                <span className="font-semibold text-text-main font-mono">{calcD1ReadsPct}% of Free</span>
              </div>
              <div className="w-full bg-black/10 dark:bg-white/10 rounded-full h-1.5 overflow-hidden">
                <div
                  className="h-full rounded-full bg-blue-500 transition-all"
                  style={{ width: `${Math.max(2, calcD1ReadsPct)}%` }}
                />
              </div>
              <span className="text-[10px] text-text-muted mt-1 block">
                {(dailyRequests * 2).toLocaleString()} / 5,000,000 free reads/day
              </span>
            </div>
          </div>
        </div>
      </Card>

      {/* Category Tabs & Search Bar */}
      <div className="flex flex-col md:flex-row items-stretch md:items-center justify-between gap-3 pt-2">
        {/* Category Tabs */}
        <div className="flex items-center gap-1.5 overflow-x-auto pb-1 custom-scrollbar">
          {CATEGORIES.map((cat) => (
            <button
              key={cat.id}
              onClick={() => setActiveTab(cat.id)}
              className={`shrink-0 px-3 py-1.5 rounded-lg text-xs font-medium transition-all inline-flex items-center gap-1.5 cursor-pointer ${
                activeTab === cat.id
                  ? "bg-primary text-white shadow-sm"
                  : "bg-surface text-text-muted hover:bg-surface-2 hover:text-text-main border border-border-subtle"
              }`}
            >
              <span className="material-symbols-outlined text-[16px]">{cat.icon}</span>
              <span>{cat.label}</span>
            </button>
          ))}
        </div>

        {/* Search & Plan Filter */}
        <div className="flex items-center gap-2 shrink-0">
          <div className="relative w-full md:w-56">
            <span className="material-symbols-outlined absolute left-2.5 top-1/2 -translate-y-1/2 text-text-muted text-[16px] pointer-events-none">
              search
            </span>
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search limits (timeout, d1, cpu...)"
              className="w-full h-8 pl-8 pr-7 rounded-lg border border-border bg-surface text-xs focus:outline-none focus:border-primary/50 transition-colors"
            />
            {searchQuery && (
              <button
                onClick={() => setSearchQuery("")}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 text-text-muted hover:text-text-main p-0.5"
              >
                <span className="material-symbols-outlined text-[14px]">close</span>
              </button>
            )}
          </div>

          <div className="inline-flex rounded-lg border border-border bg-surface p-0.5 text-xs shrink-0">
            <button
              onClick={() => setPlanFilter("compare")}
              className={`px-2 py-1 rounded-md transition-colors cursor-pointer ${
                planFilter === "compare" ? "bg-primary text-white font-medium" : "text-text-muted hover:text-text-main"
              }`}
            >
              Compare
            </button>
            <button
              onClick={() => setPlanFilter("free")}
              className={`px-2 py-1 rounded-md transition-colors cursor-pointer ${
                planFilter === "free" ? "bg-primary text-white font-medium" : "text-text-muted hover:text-text-main"
              }`}
            >
              Free
            </button>
            <button
              onClick={() => setPlanFilter("paid")}
              className={`px-2 py-1 rounded-md transition-colors cursor-pointer ${
                planFilter === "paid" ? "bg-primary text-white font-medium" : "text-text-muted hover:text-text-main"
              }`}
            >
              Paid ($5)
            </button>
          </div>
        </div>
      </div>

      {/* Limits Grid / Table */}
      <div className="space-y-3">
        {filteredLimits.length === 0 ? (
          <Card padding="lg" className="text-center py-12">
            <span className="material-symbols-outlined text-4xl text-text-muted mb-2 block">
              search_off
            </span>
            <p className="text-sm font-medium text-text-main">No Cloudflare limits match your search</p>
            <p className="text-xs text-text-muted mt-1">Try another keyword or select All Limits tab</p>
          </Card>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
            {filteredLimits.map((item, idx) => (
              <div
                key={`${item.category}-${item.name}-${idx}`}
                className={`p-4 rounded-xl border transition-all ${
                  item.warning
                    ? "border-amber-500/40 bg-surface shadow-[var(--shadow-soft)] ring-1 ring-amber-500/10"
                    : "border-border-subtle bg-surface hover:border-border hover:shadow-[var(--shadow-soft)]"
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-start gap-2.5 min-w-0">
                    <div className="p-1.5 rounded-lg bg-surface-2 text-text-muted shrink-0 mt-0.5">
                      <span className="material-symbols-outlined text-[18px]">{item.icon}</span>
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <h4 className="font-semibold text-xs text-text-main">{item.name}</h4>
                        <span className="text-[10px] px-1.5 py-0.2 rounded bg-surface-2 text-text-muted font-medium">
                          {item.categoryLabel}
                        </span>
                      </div>
                      <p className="text-[11px] text-text-muted mt-0.5 leading-relaxed">{item.impact}</p>
                    </div>
                  </div>

                  {item.warning ? (
                    <Badge variant="warning" size="sm" icon="warning">
                      Caution
                    </Badge>
                  ) : item.freeSafe ? (
                    <Badge variant="success" size="sm">
                      Free Safe
                    </Badge>
                  ) : (
                    <Badge variant="primary" size="sm">
                      Paid Rec.
                    </Badge>
                  )}
                </div>

                {/* Plan Value Comparison Boxes */}
                <div className="grid grid-cols-2 gap-2 mt-3 pt-3 border-t border-border-subtle">
                  {(planFilter === "compare" || planFilter === "free") && (
                    <div className={`p-2.5 rounded-lg ${planFilter === "free" ? "col-span-2" : ""} bg-surface-2/70 border border-border-subtle`}>
                      <span className="text-[10px] font-semibold text-text-muted uppercase tracking-wider block mb-0.5">
                        Free Plan
                      </span>
                      <span className="text-xs font-semibold text-text-main font-mono break-words">
                        {item.free}
                      </span>
                    </div>
                  )}

                  {(planFilter === "compare" || planFilter === "paid") && (
                    <div className={`p-2.5 rounded-lg ${planFilter === "paid" ? "col-span-2" : ""} bg-brand-500/[0.04] border border-brand-500/20`}>
                      <span className="text-[10px] font-semibold text-brand-600 dark:text-brand-400 uppercase tracking-wider block mb-0.5">
                        Workers Paid ($5/mo)
                      </span>
                      <span className="text-xs font-semibold text-brand-600 dark:text-brand-300 font-mono break-words">
                        {item.paid}
                      </span>
                    </div>
                  )}
                </div>

                {/* Pro-Tip footer */}
                {item.tip && (
                  <div className="mt-2.5 text-[11px] text-text-muted flex items-start gap-1.5 bg-black/[0.02] dark:bg-white/[0.02] p-2 rounded-lg">
                    <span className="material-symbols-outlined text-primary text-[14px] shrink-0 mt-0.5">
                      tips_and_updates
                    </span>
                    <span className="leading-relaxed">{item.tip}</span>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Helpful Links & Guide Footer */}
      <Card padding="md">
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
          <div>
            <h3 className="font-semibold text-sm text-text-main">
              Cloudflare Deployment Documentation
            </h3>
            <p className="text-xs text-text-muted mt-0.5">
              Read the complete 9Router Cloudflare deployment guide or inspect official documentation.
            </p>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <a
              href="https://developers.cloudflare.com/d1/platform/limits/"
              target="_blank"
              rel="noreferrer"
              className="px-3 py-1.5 rounded-lg bg-surface-2 border border-border text-xs font-medium text-text-main hover:bg-surface-3 transition-colors inline-flex items-center gap-1 cursor-pointer"
            >
              <span>D1 Limits</span>
              <span className="material-symbols-outlined text-[13px]">open_in_new</span>
            </a>
            <a
              href="https://developers.cloudflare.com/kv/platform/limits/"
              target="_blank"
              rel="noreferrer"
              className="px-3 py-1.5 rounded-lg bg-surface-2 border border-border text-xs font-medium text-text-main hover:bg-surface-3 transition-colors inline-flex items-center gap-1 cursor-pointer"
            >
              <span>KV Limits</span>
              <span className="material-symbols-outlined text-[13px]">open_in_new</span>
            </a>
            <a
              href="https://www.cloudflare.com/plans/developer-platform/"
              target="_blank"
              rel="noreferrer"
              className="px-3 py-1.5 rounded-lg bg-primary text-white text-xs font-medium hover:bg-primary/90 transition-colors inline-flex items-center gap-1 cursor-pointer"
            >
              <span>Cloudflare Pricing</span>
              <span className="material-symbols-outlined text-[13px]">open_in_new</span>
            </a>
          </div>
        </div>
      </Card>
    </div>
  );
}
