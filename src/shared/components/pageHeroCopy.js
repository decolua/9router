// Distinct page introductions for every 9Router menu.
// The four workbench routes (model-editor, skills, arena, experiments) carry
// their own richer hero in-page and are intentionally absent here.
export const PAGE_HERO_COPY = {
  "/dashboard": {
    eyebrow: "Endpoint & Keys",
    title: "One address, scoped by key",
    subtitle: "Issue access keys for clients, set quota and model scope, and publish the endpoint locally or over a tunnel.",
  },
  "/dashboard/endpoint": {
    eyebrow: "Endpoint & Keys",
    title: "One address, scoped by key",
    subtitle: "Issue access keys for clients, set quota and model scope, and publish the endpoint locally or over a tunnel.",
  },
  "/dashboard/providers": {
    eyebrow: "Provider Connections",
    title: "Connect every upstream",
    subtitle: "Sign in, paste a token or pair a device, then verify which providers are live before routing traffic.",
  },
  "/dashboard/combos": {
    eyebrow: "Model Routes",
    title: "Send one name to many models",
    subtitle: "Group models into failover routes so a single model ID keeps working when an upstream slows down or fails.",
  },
  "/dashboard/usage": {
    eyebrow: "Usage & Analytics",
    title: "Read the traffic, not just totals",
    subtitle: "Follow requests, tokens, spend and errors in one continuous ledger, from the last hour back to the first call.",
  },
  "/dashboard/quota": {
    eyebrow: "Quota Tracker",
    title: "Know what is left",
    subtitle: "Watch provider limits, reset windows and remaining capacity before a request hits a ceiling.",
  },
  "/dashboard/cli-tools": {
    eyebrow: "CLI Tools",
    title: "Put the router in your terminal",
    subtitle: "Configure Codex, Claude Code, Cursor and other local tools to send their calls through 9Router.",
  },
  "/dashboard/token-saver": {
    eyebrow: "Token Saver",
    title: "Spend fewer tokens per call",
    subtitle: "Trim repeated system context and compress tool output so the same work uses less input and output.",
  },
  "/dashboard/auto-harvester": {
    eyebrow: "Provider Discovery",
    title: "Find free capacity automatically",
    subtitle: "Discover usable upstreams, test their endpoints and add working credentials to your provider pool.",
  },
  "/dashboard/request-debug": {
    eyebrow: "Request Debug",
    title: "Inspect calls as they happen",
    subtitle: "Trace captured requests and responses, status codes and timing to see exactly where a call went wrong.",
  },
  "/dashboard/logs": {
    eyebrow: "Activity Logs",
    title: "The recent record, in order",
    subtitle: "Read timestamped events from the proxy and dashboard to follow changes, warnings and failures.",
  },
  "/dashboard/translator": {
    eyebrow: "Translator",
    title: "Convert between request formats",
    subtitle: "Step through source, OpenAI intermediate and provider payloads to see how each request is rewritten.",
  },
  "/dashboard/proxy-pools": {
    eyebrow: "Network Pools",
    title: "Route through clean exits",
    subtitle: "Manage proxy endpoints and relay deployments, then assign them to the connections that need them.",
  },
  "/dashboard/profile": {
    eyebrow: "Instance Settings",
    title: "Set the rules for this instance",
    subtitle: "Change the dashboard password, permissions, backups and appearance from one place.",
  },
  "/dashboard/changelog": {
    eyebrow: "Release Ledger",
    title: "Every change, dated",
    subtitle: "Browse the full version history with the fixes, new menus and behaviour changes shipped in each release.",
  },
  "/dashboard/api-key-usage": {
    eyebrow: "Key Usage",
    title: "A narrower view of the ledger",
    subtitle: "See requests, tokens, spend and recent calls for the key signed into this session.",
  },
  "/dashboard/console-log": {
    eyebrow: "Console Log",
    title: "Browser-side diagnostics",
    subtitle: "Read console messages captured from the dashboard so client-side errors are easy to trace.",
  },
  "/dashboard/error-log": {
    eyebrow: "Error Log",
    title: "Failures worth reviewing",
    subtitle: "Collect proxy and runtime errors with their context so recurring faults stand out.",
  },
  "/dashboard/media-providers/web": {
    eyebrow: "Web Search & Fetch",
    title: "Give models the live web",
    subtitle: "Connect search and fetch providers so tools can look up pages and return current answers.",
  },
  "/dashboard/pxpipe": {
    eyebrow: "PXPIPE",
    title: "Bridge image and media pipelines",
    subtitle: "Route image, audio and file workloads through dedicated media providers and inspect their results.",
  },
  "/dashboard/mitm": {
    eyebrow: "MITM Server",
    title: "Intercept IDE traffic safely",
    subtitle: "Redirect Antigravity and Copilot calls through localhost so they can use any provider in 9Router.",
  },
  "/dashboard/plugins": {
    eyebrow: "Plugins",
    title: "Extend the router",
    subtitle: "Add optional integrations and hooks without changing the core proxy.",
  },
  "/dashboard/settings/pricing": {
    eyebrow: "Pricing",
    title: "Keep cost estimates honest",
    subtitle: "Set per-model rates used to calculate spend in Usage, quotas and key reports.",
  },
  "/dashboard/basic-chat": {
    eyebrow: "Basic Chat",
    title: "Try a model directly",
    subtitle: "Send a quick message to any connected model and check the response before wiring up a client.",
  },
};
