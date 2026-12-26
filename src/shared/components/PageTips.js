"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";

// Contextual guidance for every menu. The dashboard no longer prints a page
// title, so this strip carries what the old banner did: context, the rules of
// the screen, and the next action worth taking.
const CONTENT = {
  "/dashboard": {
    icon: "space_dashboard",
    lead: "Everything the router exposes lives here: the base URL clients call, the key policy, and the traffic that follows.",
    tips: [
      ["link", "One endpoint", "Point any OpenAI compatible client at /v1 and it routes by model name."],
      ["key", "Scoped keys", "Issue a key per app so usage and limits stay separate."],
      ["monitoring", "Watch traffic", "Usage and request debug show what each call actually did."],
    ],
    actions: [["Endpoint", "/dashboard/endpoint"], ["Usage", "/dashboard/usage"], ["API keys", "/dashboard/endpoint"]],
  },
  "/dashboard/usage": {
    icon: "monitoring",
    lead: "Cost, tokens and latency per provider, model and key. Data comes from completed requests only.",
    tips: [
      ["date_range", "Pick a window", "Compare today against the last week before changing routing."],
      ["payments", "Cost follows pricing", "Fix a rate on the Pricing page if a provider bills differently."],
      ["bolt", "Latency lives here", "A slow provider shows up as a long average before it shows up in errors."],
    ],
    actions: [["Providers", "/dashboard/providers"], ["Request debug", "/dashboard/request-debug"]],
  },
  "/dashboard/providers": {
    icon: "hub",
    lead: "Connect upstream accounts and verify live routing you own. Anything green here can be called by its model id.",
    tips: [
      ["cable", "OAuth or key", "OAuth providers reuse a browser login, API key providers take a token."],
      ["tune", "Custom nodes", "OpenAI compatible endpoints plug in through Add provider."],
      ["science", "Test before routing", "A connection that fails its probe will fail real calls too."],
    ],
    actions: [["Model Studio", "/dashboard/model-editor"], ["Combos", "/dashboard/combos"]],
  },
  "/dashboard/model-editor": {
    icon: "edit_square",
    lead: "Rename a model, pin a context window, attach a skill or route it through a combo. The name you set here is the id clients send.",
    tips: [
      ["badge", "Names are ids", "Renaming a used model updates keys that referenced it."],
      ["psychology_alt", "Skills attach here", "Bind an instruction pack and every call carries it."],
      ["folder", "Groups filter", "Use folders to keep large model libraries readable."],
    ],
    actions: [["Skill Studio", "/dashboard/skills"], ["Combos", "/dashboard/combos"]],
  },
  "/dashboard/skills": {
    icon: "psychology_alt",
    lead: "Instruction packs imported from a file, a GitHub link or pasted text. Attached skills are prepended as a system prompt on every call.",
    tips: [
      ["upload_file", "Import once", "Markdown files and raw GitHub links keep their formatting."],
      ["link", "Provider wildcard", "provider/* covers new models without editing the skill again."],
      ["receipt_long", "Counts as tokens", "Long skills cost context on every request, keep them tight."],
    ],
    actions: [["Model Studio", "/dashboard/model-editor"], ["Request debug", "/dashboard/request-debug"]],
  },
  "/dashboard/combos": {
    icon: "alt_route",
    lead: "One name, several models. Pick how the router chooses between them on each request.",
    tips: [
      ["swap_horiz", "Fallback", "Tries in order, moves on when a model fails."],
      ["shuffle", "Round robin", "Spreads load evenly across the members."],
      ["balance", "Fusion and smart", "Fusion merges parallel answers, smart scores each turn."],
    ],
    actions: [["Model Studio", "/dashboard/model-editor"], ["Usage", "/dashboard/usage"]],
  },
  "/dashboard/endpoint": {
    icon: "vpn_key",
    lead: "The address clients call and the keys that may call it. Limits, model scope and expiry are enforced at this layer.",
    tips: [
      ["key", "Scope by model", "allowedModels accepts exact ids and provider/* wildcards."],
      ["speed", "Rate limits", "RPM and TPM stop a runaway client before it burns budget."],
      ["timer", "Expiry", "Short lived keys are the safest option for shared tools."],
    ],
    actions: [["API key usage", "/dashboard/api-key-usage"], ["Request debug", "/dashboard/request-debug"]],
  },
  "/dashboard/logs": {
    icon: "receipt_long",
    lead: "Console output and recorded errors from the router process, newest first.",
    tips: [
      ["filter_alt", "Filter first", "Search by provider or status before scrolling a long tail."],
      ["bug_report", "Errors link back", "Each failed call also appears in Request debug with its payload."],
    ],
    actions: [["Request debug", "/dashboard/request-debug"], ["Console", "/dashboard/console-log"]],
  },
  "/dashboard/request-debug": {
    icon: "bug_report",
    lead: "A full capture of routed calls: system prompt, messages, headers and the response that came back.",
    tips: [
      ["content_copy", "Copy or download", "Export a request as markdown when filing a bug."],
      ["visibility", "Secrets are redacted", "Keys and auth headers never appear in the capture."],
      ["layers", "Inspect the skill", "The system prompt block shows what a skill added."],
    ],
    actions: [["Skills", "/dashboard/skills"], ["Logs", "/dashboard/logs"]],
  },
  "/dashboard/api-key-usage": {
    icon: "analytics",
    lead: "Per-key consumption: tokens, requests and cost against the limits set on the Endpoint page.",
    tips: [
      ["groups", "Group keys", "Folders group keys that belong to one product."],
      ["restart_alt", "Reset windows", "Token windows roll on the interval chosen per key."],
    ],
    actions: [["Endpoint", "/dashboard/endpoint"], ["Usage", "/dashboard/usage"]],
  },
  "/dashboard/cli-tools": {
    icon: "terminal",
    lead: "Copy ready made configuration for the CLI agents you use, already pointed at this instance.",
    tips: [
      ["key", "Keys stay local", "Configs reference an env var rather than embedding the secret."],
      ["download", "Pick a tool", "Each card carries its own install snippet."],
    ],
    actions: [["Endpoint", "/dashboard/endpoint"], ["Providers", "/dashboard/providers"]],
  },
  "/dashboard/quota": {
    icon: "data_usage",
    lead: "Provider side quota, read from the accounts you connected. Refreshes when the source allows it.",
    tips: [
      ["update", "Manual refresh", "Some providers only report quota when a call is made."],
      ["warning", "Plan by window", "A 5h window and a weekly window behave very differently."],
    ],
    actions: [["Providers", "/dashboard/providers"]],
  },
  "/dashboard/profile": {
    icon: "settings",
    lead: "Instance level settings: password, appearance, pricing and backup.",
    tips: [
      ["lock", "Change the password", "The first login should replace the setup password."],
      ["backup", "Export before upgrades", "A full export carries keys, groups and skills."],
    ],
    actions: [["Pricing", "/dashboard/settings/pricing"], ["Changelog", "/dashboard/changelog"]],
  },
  "/dashboard/changelog": {
    icon: "history_edu",
    lead: "Every release of this instance. Older releases load on demand.",
    tips: [
      ["new_releases", "Newest first", "The version chip in the sidebar matches this list."],
      ["github", "Upstream too", "Switch tabs to compare with the decolua releases."],
    ],
    actions: [["Usage", "/dashboard/usage"]],
  },
  "/dashboard/arena": {
    icon: "compare_arrows",
    lead: "Send the same prompt to several models and read the answers side by side.",
    tips: [
      ["speed", "Same settings", "Temperature and max tokens are shared across the panel."],
      ["payments", "Costs multiply", "Every column is a billed call."],
    ],
    actions: [["Combos", "/dashboard/combos"]],
  },
  "/dashboard/basic-chat": {
    icon: "chat",
    lead: "A minimal chat client for testing a model or key without leaving the dashboard.",
    tips: [
      ["key", "Pick the model", "Whatever you choose is what clients can call."],
      ["stream", "Streaming on", "Responses stream token by token like a normal client."],
    ],
    actions: [["Endpoint", "/dashboard/endpoint"], ["Usage", "/dashboard/usage"]],
  },
  "/dashboard/translator": {
    icon: "translate",
    lead: "Rewrite payloads between API shapes so a client and a provider that speak differently can still talk.",
    tips: [
      ["rule", "One rule per transform", "Rules run in order, so put narrow matches first."],
      ["science", "Test with a capture", "Request debug shows the payload before translation."],
    ],
    actions: [["Request debug", "/dashboard/request-debug"]],
  },
  "/dashboard/plugins": {
    icon: "extension",
    lead: "Optional add ons that hook into request handling.",
    tips: [
      ["toggle_on", "Enable per plugin", "Disabled plugins stay installed but never run."],
      ["description", "Read the scope", "Each plugin lists which stage it touches."],
    ],
    actions: [["Experiments", "/dashboard/experiments"]],
  },
  "/dashboard/experiments": {
    icon: "science",
    lead: "Feature flags that are still settling. Safe to leave off unless a menu tells you otherwise.",
    tips: [
      ["flag", "Opt in per feature", "Flags apply to the whole instance, not one key."],
      ["restart_alt", "Reload after change", "Some flags only apply to new requests."],
    ],
    actions: [["Plugins", "/dashboard/plugins"]],
  },
  "/dashboard/auto-harvester": {
    icon: "travel_explore",
    lead: "Collect free proxy sources and keep only what passes a health check.",
    tips: [
      ["speed", "Test before use", "Untested pools are dead weight and slow retries."],
      ["update", "Schedule it", "Refresh on a timer instead of clicking harvest."],
    ],
    actions: [["Proxy pools", "/dashboard/proxy-pools"]],
  },
  "/dashboard/console-log": {
    icon: "terminal",
    lead: "Live server console with level filters, useful when a provider misbehaves.",
    tips: [
      ["filter_alt", "Filter by level", "Errors and warnings only is the fastest view."],
      ["autorenew", "Follow the tail", "Auto scroll stays on until you scroll up."],
    ],
    actions: [["Error log", "/dashboard/error-log"], ["Request debug", "/dashboard/request-debug"]],
  },
  "/dashboard/error-log": {
    icon: "report",
    lead: "Recorded failures with the request that caused them, kept for quick comparison.",
    tips: [
      ["bug_report", "Pair with debug", "The same call is available with its full payload."],
      ["delete_sweep", "Clear when done", "Old entries hide new ones once the list grows."],
    ],
    actions: [["Console", "/dashboard/console-log"], ["Request debug", "/dashboard/request-debug"]],
  },
  "/dashboard/media-providers/web": {
    icon: "explore",
    lead: "Web search and fetch providers, routed the same way as chat models.",
    tips: [
      ["search", "Keys per provider", "Each search backend needs its own credential."],
      ["public", "Fetch honours proxies", "Outbound proxy pools apply here too."],
    ],
    actions: [["Providers", "/dashboard/providers"], ["Proxy pools", "/dashboard/proxy-pools"]],
  },
  "/dashboard/token-saver": {
    icon: "savings",
    lead: "Trim prompt overhead before the request reaches a paid provider.",
    tips: [
      ["compress", "Rules run in order", "Narrow matches first so broad rules do not swallow them."],
      ["science", "Check the diff", "Request debug shows the payload after trimming."],
    ],
    actions: [["Request debug", "/dashboard/request-debug"], ["Usage", "/dashboard/usage"]],
  },
  "/dashboard/mitm": {
    icon: "security",
    lead: "Intercept traffic for clients that cannot be pointed at a custom base URL.",
    tips: [
      ["lock", "Certificate first", "Install the local CA before expecting traffic."],
      ["swap_horiz", "Alias hostnames", "Aliases decide which upstream a host maps to."],
    ],
    actions: [["Endpoint", "/dashboard/endpoint"], ["CLI tools", "/dashboard/cli-tools"]],
  },
  "/dashboard/pxpipe": {
    icon: "conversion_path",
    lead: "Prompt transformation pipeline for requests that need reshaping before routing.",
    tips: [
      ["rule", "One stage each", "Keep stages small so a failure is easy to place."],
      ["visibility", "Inspect a capture", "Request debug stores the pre and post payload."],
    ],
    actions: [["Request debug", "/dashboard/request-debug"]],
  },
  "/dashboard/proxy-pools": {
    icon: "lan",
    lead: "Outbound proxies for provider calls that need a different egress.",
    tips: [
      ["check_circle", "Health first", "A failing pool returns errors for every provider using it."],
      ["link", "Bind per provider", "A proxy only applies where it is selected."],
    ],
    actions: [["Providers", "/dashboard/providers"]],
  },
};

const FALLBACK = {
  icon: "tips_and_updates",
  lead: "Settings and controls for this menu live on this screen.",
  tips: [["info", "Start at the top", "Filters and actions sit above the list."]],
  actions: [["Dashboard", "/dashboard"]],
};

export default function PageTips() {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const data = CONTENT[pathname];

  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  if (!pathname?.startsWith("/dashboard") || !data) return null;

  return (
    <div className={`guide-dock ${open ? "is-open" : ""}`} aria-label="Page guide">
      {open && (
        <section className="guide-sheet" role="dialog" aria-label="Page guide">
          <header className="guide-head">
            <span className="guide-icon material-symbols-outlined">{data.icon}</span>
            <div className="guide-head-text">
              <p className="guide-eyebrow">Page guide</p>
              <p className="guide-head-title">How this screen works</p>
            </div>
            <button type="button" className="guide-close" onClick={() => setOpen(false)} aria-label="Close page guide">
              <span className="material-symbols-outlined">close</span>
            </button>
          </header>
          <p className="guide-lead">{data.lead}</p>
          <ul className="guide-tips">
            {data.tips.map(([icon, title, text]) => (
              <li key={title}>
                <span className="material-symbols-outlined">{icon}</span>
                <div>
                  <strong>{title}</strong>
                  <p>{text}</p>
                </div>
              </li>
            ))}
          </ul>
          {data.actions?.length > 0 && (
            <div className="guide-actions">
              <span className="guide-actions-label">Jump to</span>
              {data.actions.map(([label, href]) => (
                <Link key={href + label} href={href} className="guide-action" onClick={() => setOpen(false)}>
                  {label}
                  <span className="material-symbols-outlined">arrow_forward</span>
                </Link>
              ))}
            </div>
          )}
        </section>
      )}
      <button
        type="button"
        className="guide-fab"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-label={open ? "Close page guide" : "Open page guide"}
      >
        <span className="material-symbols-outlined">{open ? "close" : "help"}</span>
        <span className="guide-fab-text">Guide</span>
      </button>
    </div>
  );
}
