"use client";

// One auto-provision per page load: two concurrent loads (StrictMode remount)
// both seeing "no keys" would each create one, leaving a duplicate behind.
let defaultKeyProvisionInFlight = false;


import { useState, useEffect, useRef, useCallback } from "react";
import { uiConfirm, uiPrompt } from "@/shared/ui/dialogBus";
import { useNotificationStore } from "@/store/notificationStore";
import PropTypes from "prop-types";
import { Card, Button, Input, Select, Modal, CardSkeleton, Toggle, ConfirmModal, ModelSelectModal, SegmentedControl, GroupPickerModal } from "@/shared/components";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import { nextResetAt, formatDuration } from "@/shared/utils/interval";
import HostStatsCard from "./components/HostStatsCard";
import { useNow } from "@/shared/hooks/useNow";
import { resolveRouterOrigin } from "@/shared/utils/publicOrigin";
import {
  TUNNEL_BENEFITS,
  TUNNEL_PING_INTERVAL_MS,
  TUNNEL_PING_MAX_MS,
  STATUS_POLL_FAST_MS,
  REACHABLE_MISS_THRESHOLD,
  CLIENT_PING_FAST_MS,
} from "./endpointConstants";
import { clientPingUrl, clientPingAny } from "./endpointPing";
import { cn } from "@/shared/utils/cn";
import useSettingsStore from "@/store/settingsStore";
import GroupChips from "@/shared/components/GroupChips";
import EndpointRow from "./components/EndpointRow";
import BulkEditKeys from "./components/BulkEditKeys";
import StatusAlert from "./components/StatusAlert";
import Tooltip from "./components/Tooltip";
import SecurityWarning from "./components/SecurityWarning";

function formatTokensNumber(num) {
  if (!num || num <= 0) return "0";
  if (num >= 1_000_000_000) return (num / 1_000_000_000).toFixed(2) + "B";
  if (num >= 1_000_000) return (num / 1_000_000).toFixed(2) + "M";
  if (num >= 1_000) return (num / 1_000).toFixed(1) + "K";
  return num.toLocaleString();
}

// The cost counter is stamped with the UTC day it belongs to, so a stale stamp means
// zero spent today, showing the raw counter would keep yesterday's total on screen.
function spentTodayOf(key) {
  const today = new Date().toISOString().slice(0, 10);
  return key?.costDay === today ? Number(key.costSpent) || 0 : 0;
}

// One budget per key: the owner picks tokens, money or request count, and the UI
// shows whichever one is selected. All three caps can stay stored so switching
// back and forth does not lose the numbers.
// Each budget answers a different question, so the picker keeps all three visible and
// gives each one its own accent. A dropdown reduced this to a single grey line of text,
// which hid two thirds of the choice and made the most consequential setting in the form
// look like the least important one.
const LIMIT_KIND_OPTIONS = [
  {
    value: "tokens",
    label: "Token volume",
    blurb: "Adds up prompt and completion tokens, so a long conversation costs more than a short one.",
    icon: "token",
    tone: "text-sky-400",
    tint: "bg-sky-500/10",
    chip: "bg-sky-500/15",
    border: "border-sky-500/60",
    glow: "shadow-[0_0_0_1px_rgba(56,189,248,0.25),0_8px_24px_-12px_rgba(56,189,248,0.55)]",
  },
  {
    value: "cost",
    label: "USD spend",
    blurb: "Charges every call at the model's price in USD and starts over at midnight UTC.",
    icon: "account_balance_wallet",
    tone: "text-emerald-400",
    tint: "bg-emerald-500/10",
    chip: "bg-emerald-500/15",
    border: "border-emerald-500/60",
    glow: "shadow-[0_0_0_1px_rgba(52,211,153,0.25),0_8px_24px_-12px_rgba(52,211,153,0.55)]",
  },
  {
    value: "requests",
    label: "Request count",
    blurb: "Counts calls instead of size, so a huge prompt and a tiny one cost the same.",
    icon: "electric_bolt",
    tone: "text-teal-500",
    tint: "bg-teal-500/10",
    chip: "bg-teal-500/15",
    border: "border-teal-500/60",
    glow: "shadow-[0_0_0_1px_rgba(167,139,250,0.25),0_8px_24px_-12px_rgba(167,139,250,0.55)]",
  },
];

function LimitKindPicker({ value, onChange }) {
  return (
    <div className="flex flex-col gap-2">
      <label className="text-sm font-medium text-text-main">Limit Type</label>
      <div role="radiogroup" aria-label="Limit Type" className="flex flex-col gap-2">
        {LIMIT_KIND_OPTIONS.map((opt) => {
          const selected = value === opt.value;
          return (
            <button
              key={opt.value}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => onChange(opt.value)}
              className={cn(
                // A full-width row, because the editor is a 512px column: three side-by-side
                // cards squeezed each blurb into five short lines and hid the choice again.
                "chrome-focus group flex w-full items-center gap-3 rounded-[14px] border p-3 text-left",
                "transition-all duration-[var(--motion-fast)]",
                // Unselected rows keep their accent, faint, so the list never reads as three
                // identical grey strips; selecting deepens the colour already there.
                selected
                  ? `${opt.tint} ${opt.border} ${opt.glow}`
                  : "border-border/50 bg-surface-2/40 hover:border-border hover:bg-black/5 dark:hover:bg-white/5"
              )}
            >
              <span
                aria-hidden="true"
                className={cn(
                  "flex h-9 w-9 shrink-0 items-center justify-center rounded-[11px]",
                  opt.chip,
                  opt.tone,
                  selected ? "opacity-100" : "opacity-70"
                )}
              >
                <span className="material-symbols-outlined text-[19px] leading-none">{opt.icon}</span>
              </span>
              <span className="min-w-0 flex-1">
                <span className={cn("block text-sm font-semibold", selected ? opt.tone : "text-text-main")}>
                  {opt.label}
                </span>
                <span className="mt-1 block text-xs leading-snug text-text-muted">{opt.blurb}</span>
              </span>
              <span
                aria-hidden="true"
                className={cn(
                  "flex h-4 w-4 shrink-0 items-center justify-center rounded-full border transition-colors",
                  selected ? `${opt.border} ${opt.tone}` : "border-text-muted/50 text-transparent"
                )}
              >
                <span className={cn("h-2 w-2 rounded-full", selected ? "bg-current" : "bg-transparent")} />
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

LimitKindPicker.propTypes = {
  value: PropTypes.string.isRequired,
  onChange: PropTypes.func.isRequired,
};
function limitKindOf(key) {
  return key?.limitKind === "cost" || key?.limitKind === "requests" ? key.limitKind : "tokens";
}

function limitCapOf(key, kind = limitKindOf(key)) {
  if (kind === "cost") return Number(key?.dailyCostLimit) || 0;
  if (kind === "requests") return Number(key?.requestLimit) || 0;
  return Number(key?.tokenLimit) || 0;
}

function limitUsedOf(key, kind = limitKindOf(key)) {
  if (kind === "cost") return spentTodayOf(key);
  if (kind === "requests") return Number(key?.usedRequests) || 0;
  return Number(key?.usedTokens) || 0;
}

function formatLimitValue(kind, value) {
  const n = Number(value) || 0;
  if (kind === "cost") return `$${n.toFixed(2)}`;
  if (kind === "requests") return `${n.toLocaleString()} req`;
  return `${formatTokensNumber(n)} tokens`;
}

function limitFieldLabel(kind) {
  if (kind === "cost") return "Cost Limit (USD)";
  if (kind === "requests") return "Request Limit";
  return "Token Limit";
}

// One number whose meaning changes with the kind, so the hint has to state the unit's
// own rule instead of a generic "0 means unlimited": a token cap and a request cap are
// counted per window, while a cost cap is counted per UTC day and priced per request.
function limitHint(kind, creatorTokenLimit = 0) {
  if (kind === "cost") {
    return "Charges every call at the model's price and adds it up in USD, so the same amount of text costs more on an expensive model. Once today's total (UTC) passes this amount the key answers 429 until 00:00 UTC. 0 = unlimited.";
  }
  if (kind === "requests") {
    return "Counts calls, not size: one call is one request however many tokens it spends, so a huge prompt counts the same as a tiny one. Once the count is reached the key answers 429 until the window resets. 0 = unlimited.";
  }
  const base = "Adds up prompt and completion tokens across the reset window, so a long conversation costs more than a short one. When the total is used up the key answers 429 until the window resets. 0 = unlimited.";
  return creatorTokenLimit > 0
    ? `${base} Your maximum is ${creatorTokenLimit.toLocaleString()} tokens.`
    : base;
}

function limitPlaceholder(kind) {
  if (kind === "cost") return "2.50";
  if (kind === "requests") return "1000";
  return "e.g. 88000000";
}

// The active budget as a badge. Colour is the only cue that the key is out of room,
// so it turns red the moment the used value reaches the cap.
function LimitBadge({ entry }) {
  const kind = limitKindOf(entry);
  const cap = limitCapOf(entry, kind);
  const used = limitUsedOf(entry, kind);
  const exhausted = cap > 0 && used >= cap;
  return (
    <span className={cn(
      "text-xs max-w-full truncate px-2 py-0.5 rounded font-medium",
      exhausted ? "bg-red-500/10 text-red-500" : "bg-primary/10 text-primary"
    )}>
      Usage: {formatLimitValue(kind, used)} / {cap > 0 ? formatLimitValue(kind, cap) : "Unlimited"}
    </span>
  );
}

// The key editor carries a dozen fields; grouping them by what they control keeps
// the form readable instead of one undifferentiated stack of inputs.
function FormSection({ icon, title, description, children }) {
  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-start gap-2 pb-2 border-b border-border-subtle">
        <span className="material-symbols-outlined text-[18px] leading-6 text-text-muted">{icon}</span>
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-text-main">{title}</h3>
          {description && <p className="mt-0.5 text-xs text-text-muted">{description}</p>}
        </div>
      </div>
      {children}
    </section>
  );
}

const RESET_INTERVAL_OPTIONS = [
  { value: "never", label: "Never reset" },
  { value: "5h", label: "Every 5 Hours (5h)" },
  { value: "7d", label: "Every 7 Days (7d)" },
  { value: "14d", label: "Every 14 Days (14d)" },
  { value: "30d", label: "Every 30 Days (30d)" },
  { value: "custom", label: "Custom Interval..." },
];

const PERMISSION_OPTIONS = [
  { key: "manageApiKeys", label: "Create, edit and delete API keys", icon: "vpn_key", desc: "Lets this key manage other API keys" },
  { key: "manageModels", label: "Create, edit and delete models", icon: "model_training", desc: "Custom models, aliases and combos" },
  { key: "manageProviders", label: "Create, edit and delete providers", icon: "hub", desc: "Provider connections and API keys" },
  { key: "manageTools", label: "Use CLI tools and token saver", icon: "integration_instructions", desc: "Request transformers and the CLI install page" },
  { key: "manageAdvanced", label: "Open console log, translator and proxy pools", icon: "lan", desc: "Debugging and network plumbing" },
  { key: "managePlugins", label: "Manage custom plugins", icon: "extension", desc: "Plugins that change how requests are handled" },
  { key: "manageMediaProviders", label: "Manage media providers", icon: "photo_library", desc: "Image, audio and embedding connections" },
  { key: "viewUsage", label: "View usage", icon: "monitoring", desc: "Usage numbers for this key only" },
];

const EMPTY_PERMISSIONS = { manageApiKeys: false, manageModels: false, manageProviders: false, manageTools: false, manageAdvanced: false, managePlugins: false, manageMediaProviders: false, viewUsage: true };

const PERMISSIONS_LOCKED_REASON = "Locked. Sign in with the dashboard password to change permissions.";

function ResetCountdown({ resetInterval, lastResetAt }) {
  const now = useNow(true);
  if (!resetInterval || resetInterval === "never") return null;
  const due = nextResetAt(resetInterval, lastResetAt);
  if (!due) return null;
  const remaining = new Date(due).getTime() - now;
  return (
    <span className="text-xs max-w-full truncate px-2 py-0.5 rounded-[var(--r-chip)] bg-surface-2 text-text-muted border border-border-subtle">
      {remaining <= 0 ? "Resetting..." : `Next reset: ${formatDuration(remaining)}`}
    </span>
  );
}

ResetCountdown.propTypes = {
  resetInterval: PropTypes.string,
  lastResetAt: PropTypes.string,
};

function PermissionsEditor({ value, onChange, allowed, locked, lockedReason }) {
  // A locked editor ignores whatever the parent holds and renders the default,
  // so what the form shows is what the key will actually be created with.
  const effective = locked ? EMPTY_PERMISSIONS : value;
  return (
    <div className="flex flex-col gap-1.5">
      <label className="text-sm font-medium text-text-main">Permissions</label>
      <p className="text-xs text-text-muted">
        What this key may do once it signs in. The sidebar and the forms it opens follow these.
      </p>
      {locked && (
        <p className="mt-1 rounded-lg border border-border-subtle bg-surface-2 px-3 py-2 text-xs text-text-muted">
          {lockedReason}
        </p>
      )}
      <div className="flex flex-col gap-1.5 mt-1">
        {PERMISSION_OPTIONS.map((opt) => {
          const unavailable = locked || !allowed[opt.key];
          const checked = Boolean(effective?.[opt.key]);
          const note = locked ? lockedReason : unavailable ? "Your key does not hold this permission" : opt.desc;
          return (
            <label
              key={opt.key}
              className={cn(
                "flex items-start gap-2.5 rounded-lg border border-border-subtle bg-surface-2 px-3 py-2.5 transition-colors",
                unavailable ? "opacity-50 cursor-not-allowed" : "cursor-pointer hover:border-primary/40"
              )}
            >
              <input
                type="checkbox"
                className="mt-0.5 size-4 accent-[var(--color-primary)] shrink-0"
                checked={checked}
                disabled={unavailable}
                onChange={(e) => onChange({ ...EMPTY_PERMISSIONS, ...value, [opt.key]: e.target.checked })}
              />
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="flex items-center gap-1.5 text-sm font-medium text-text-main">
                  <span className="material-symbols-outlined text-[16px] text-primary">{opt.icon}</span>
                  {opt.label}
                </span>
                <span className="text-xs text-text-muted">{note}</span>
              </span>
            </label>
          );
        })}
      </div>
    </div>
  );
}

PermissionsEditor.propTypes = {
  value: PropTypes.object,
  onChange: PropTypes.func.isRequired,
  allowed: PropTypes.object,
  locked: PropTypes.bool,
  lockedReason: PropTypes.string,
};

function generateSnippet(lang, apiKey, baseUrl) {
  const url = `${baseUrl}/v1/chat/completions`;
  const model = "gpt-4";
  if (lang === "curl") return `curl -X POST "${url}" \\
  -H "Authorization: Bearer ${apiKey}" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"${model}","messages":[{"role":"user","content":"Hello"}]}'`;
  if (lang === "python") return `import requests\n\nresp = requests.post("${url}",\n headers={"Authorization": "Bearer ${apiKey}", "Content-Type": "application/json"},\n json={"model": "${model}", "messages": [{"role": "user", "content": "Hello"}]}\n)\nprint(resp.json())`;
  if (lang === "node") return `const resp = await fetch("${url}", {\n method: "POST",\n headers: { "Authorization": "Bearer ${apiKey}", "Content-Type": "application/json" },\n body: JSON.stringify({ model: "${model}", messages: [{ role: "user", content: "Hello" }] })\n});\nconst data = await resp.json();\nconsole.log(data);`;
  if (lang === "go") return `package main\n\nimport (\n\t"bytes"\n\t"fmt"\n\t"io"\n\t"net/http"\n)\n\nfunc main() {\n\tbody := []byte(\`{"model":"${model}","messages":[{"role":"user","content":"Hello"}]}\`)\n\treq, _ := http.NewRequest("POST", "${url}", bytes.NewBuffer(body))\n\treq.Header.Set("Authorization", "Bearer ${apiKey}")\n\treq.Header.Set("Content-Type", "application/json")\n\tresp, _ := http.DefaultClient.Do(req)\n\tdefer resp.Body.Close()\n\tb, _ := io.ReadAll(resp.Body)\n\tfmt.Println(string(b))\n}`;
  return "";
}

export default function APIPageClient({ machineId }) {
  const [keys, setKeys] = useState([]);
  // Bulk edit: which rows are ticked, and whether the dialog is open. Nothing is
  // written until Apply, and only the fields the operator ticks are sent.
  const [selectedKeyIds, setSelectedKeyIds] = useState(() => new Set());
  const [showBulkEdit, setShowBulkEdit] = useState(false);
  const [loading, setLoading] = useState(true);
  const [showAddModal, setShowAddModal] = useState(false);
  const [newKeyName, setNewKeyName] = useState("");
  const [newKeyLimit, setNewKeyLimit] = useState("");
  const [newKeyReset, setNewKeyReset] = useState("never");
  const [newKeyCustomReset, setNewKeyCustomReset] = useState("");
  const [newKeyAllowedModels, setNewKeyAllowedModels] = useState("*");
  const [newKeyRpm, setNewKeyRpm] = useState("");
  const [newKeyTpm, setNewKeyTpm] = useState("");
  const [newKeyLimitKind, setNewKeyLimitKind] = useState("tokens");
  const [newKeyExpiresAt, setNewKeyExpiresAt] = useState("");
  const [editingKey, setEditingKey] = useState(null);
  const [newKeyGroup, setNewKeyGroup] = useState("");
  const [keyGroupFilter, setKeyGroupFilter] = useState("__all");
  const [groupRegistry, setGroupRegistry] = useState([]);
  // Mirrors groupRegistry for synchronous updater resolution in persistGroups.
  const groupRegistryRef = useRef([]);
  const [groupMenuFor, setGroupMenuFor] = useState(null);
  const addNotification = useNotificationStore((state) => state.addNotification);
  const [groupKey, setGroupKey] = useState(null);
  const [editGroup, setEditGroup] = useState("");
  const [editName, setEditName] = useState("");
  const [editLimit, setEditLimit] = useState("");
  const [editReset, setEditReset] = useState("never");
  const [editCustomReset, setEditCustomReset] = useState("");
  const [editAllowedModels, setEditAllowedModels] = useState("*");
  const [editRpm, setEditRpm] = useState("");
  const [editTpm, setEditTpm] = useState("");
  const [editLimitKind, setEditLimitKind] = useState("tokens");
  const [editExpiresAt, setEditExpiresAt] = useState("");
  const [activeProviders, setActiveProviders] = useState([]);
  const [modelAliases, setModelAliases] = useState({});
  const [showModelPicker, setShowModelPicker] = useState(false);
  const [pickerTarget, setPickerTarget] = useState(null); // 'create' | 'edit'
  const [createdKey, setCreatedKey] = useState(null);
  const [confirmState, setConfirmState] = useState(null);
  const [showSnippetModal, setShowSnippetModal] = useState(null); // key object or null
  const [snippetLang, setSnippetLang] = useState("curl");

  const [requireApiKey, setRequireApiKey] = useState(false);
  // Prefix used for newly minted keys; defaults to "sk-", input starts empty.
  const [apiKeyPrefix, setApiKeyPrefix] = useState("");
  const [tunnelDashboardAccess, setTunnelDashboardAccess] = useState(false);
 const [authStatus, setAuthStatus] = useState(null);
 const [newKeyPermissions, setNewKeyPermissions] = useState({ ...EMPTY_PERMISSIONS });
 const [editPermissions, setEditPermissions] = useState({ ...EMPTY_PERMISSIONS });
 const isApiKeyUser = authStatus?.role === "apikey";
 const sessionApiKey = authStatus?.apiKey || null;
 // A key that is already inside the key table cannot hand out permissions, so the
 // whole block is inert and the value it writes is the default rather than whatever
 // the form last held. The API enforces the same rule; the point here is that the
 // form does not pretend to offer a choice it will not honour.
 const permissionsLocked = isApiKeyUser;
 const permissionsToSave = (current) => (permissionsLocked ? EMPTY_PERMISSIONS : current);
  // A key cannot edit, switch off or delete itself, so those controls are dimmed
  // instead of bouncing a 403 back at the user.
  const isOwnKey = (key) => isApiKeyUser && !!key && key.key === sessionApiKey;
  const creatorPermissions = authStatus?.permissions || { ...EMPTY_PERMISSIONS, manageApiKeys: true, manageModels: true, manageProviders: true, manageTools: true, manageAdvanced: true, managePlugins: true, manageMediaProviders: true };
 const creatorTokenLimit = authStatus?.tokenLimit || 0;
 const creatorAllowedModels = authStatus?.allowedModels || "*";
// A key that is itself limited to certain models can only hand those same models on.
const scopedModelPatterns =
  isApiKeyUser && creatorAllowedModels !== "*"
    ? String(creatorAllowedModels)
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
    : null;

 // Cloudflare Tunnel state
  const [tunnelChecking, setTunnelChecking] = useState(true);
  const [tunnelEnabled, setTunnelEnabled] = useState(false);
  const [tunnelReachable, setTunnelReachable] = useState(false);
  const [tunnelUrl, setTunnelUrl] = useState("");
  const [tunnelPublicUrl, setTunnelPublicUrl] = useState("");
  const [tunnelLoading, setTunnelLoading] = useState(false);
  const [tunnelProgress, setTunnelProgress] = useState("");
  const [tunnelStatus, setTunnelStatus] = useState(null);
  const [showEnableTunnelModal, setShowEnableTunnelModal] = useState(false);
  const [showDisableTunnelModal, setShowDisableTunnelModal] = useState(false);

  // Tailscale state
  const [tsEnabled, setTsEnabled] = useState(false);
  const [tsReachable, setTsReachable] = useState(false);
  const [tsUrl, setTsUrl] = useState("");
  const [tsLoading, setTsLoading] = useState(false);
  const [tsProgress, setTsProgress] = useState("");
  const [tsStatus, setTsStatus] = useState(null);
  const [tsAuthUrl, setTsAuthUrl] = useState("");
  const [tsAuthLabel, setTsAuthLabel] = useState("");
  const [tsInstalled, setTsInstalled] = useState(null); // null=checking, true/false
  const [tsInstalling, setTsInstalling] = useState(false);
  const [tsInstallLog, setTsInstallLog] = useState([]);
  const [tsSudoPassword, setTsSudoPassword] = useState("");
  const [tsConnecting, setTsConnecting] = useState(false);
  const [showTsModal, setShowTsModal] = useState(false);
  const [showDisableTsModal, setShowDisableTsModal] = useState(false);
  const tsLogRef = useRef(null);

  // Debounce reachable=false: server may briefly return false during background refresh.
  // Only flip UI to "reconnecting" after N consecutive misses to avoid spinner flicker.
  const tunnelMissRef = useRef(0);
  const tsMissRef = useRef(0);
  // Browser-side reachable cache (independent of backend DNS quirks)
  const tunnelClientReachableRef = useRef(false);
  const tsClientReachableRef = useRef(false);
  // Track whether reachable=true was ever observed in this session.
  // Distinguishes "Checking..." (initial cold cache) from "Reconnecting..." (lost connection).
  const tunnelEverReachableRef = useRef(false);
  const tsEverReachableRef = useRef(false);
  const [tunnelEverReachable, setTunnelEverReachable] = useState(false);
  const [tsEverReachable, setTsEverReachable] = useState(false);

  // API key visibility toggle state
  const [visibleKeys, setVisibleKeys] = useState(new Set());

  // Client-side local/remote detection (UI hint only, not a security gate)
  const [isRemoteHost] = useState(() => {
    if (typeof window === "undefined") return false;
    return !["localhost", "127.0.0.1", "::1"].includes(window.location.hostname);
  });

  const { copied, copy } = useCopyToClipboard();

  useEffect(() => {
    fetch("/api/auth/status")
      .then(res => res.json())
      .then(data => setAuthStatus(data))
      .catch(() => {});
  }, []);

  // Auto-scroll install log
  useEffect(() => {
    if (tsLogRef.current) tsLogRef.current.scrollTop = tsLogRef.current.scrollHeight;
  }, [tsInstallLog]);

  useEffect(() => {
    fetchData();
    loadSettings();
  }, []);

  // Status poll: only while degraded (not yet reachable). Stop once healthy to avoid spam.
  // Visibility re-check: refresh once when tab becomes visible.
  useEffect(() => {
    const anyEnabled = tunnelEnabled || tsEnabled;
    if (!anyEnabled) return;
    const tunnelHealthy = !tunnelEnabled || tunnelReachable;
    const tsHealthy = !tsEnabled || tsReachable;
    const allHealthy = tunnelHealthy && tsHealthy;
    const onVisible = () => { if (!document.hidden) syncTunnelStatus(); };
    document.addEventListener("visibilitychange", onVisible);
    if (allHealthy) return () => document.removeEventListener("visibilitychange", onVisible);
    const timer = setInterval(() => { if (!document.hidden) syncTunnelStatus(); }, STATUS_POLL_FAST_MS);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [tunnelEnabled, tsEnabled, tunnelReachable, tsReachable]);

  // Browser-side periodic ping: probes tunnel/tailscale URLs directly so UI stays
  // "reachable" even when backend DNS (1.1.1.1) hiccups on *.ts.net or *.trycloudflare.com.
  // Adaptive: slow when healthy, fast when degraded; pause when tab hidden.
  useEffect(() => {
    const probeBoth = async () => {
      if (document.hidden) return;
      if (tunnelEnabled && (tunnelUrl || tunnelPublicUrl)) {
        const ok = await clientPingAny(tunnelPublicUrl, tunnelUrl);
        tunnelClientReachableRef.current = ok;
        if (ok) { tunnelMissRef.current = 0; setTunnelReachable(true); if (!tunnelEverReachableRef.current) { tunnelEverReachableRef.current = true; setTunnelEverReachable(true); } }
        else { tunnelMissRef.current += 1; if (tunnelMissRef.current >= REACHABLE_MISS_THRESHOLD) setTunnelReachable(false); }
      } else {
        tunnelClientReachableRef.current = false;
      }
      if (tsEnabled && tsUrl) {
        const ok = await clientPingUrl(tsUrl);
        tsClientReachableRef.current = ok;
        if (ok) { tsMissRef.current = 0; setTsReachable(true); if (!tsEverReachableRef.current) { tsEverReachableRef.current = true; setTsEverReachable(true); } }
        else { tsMissRef.current += 1; if (tsMissRef.current >= REACHABLE_MISS_THRESHOLD) setTsReachable(false); }
      } else {
        tsClientReachableRef.current = false;
      }
    };
    const anyEnabled = (tunnelEnabled && (tunnelUrl || tunnelPublicUrl)) || (tsEnabled && tsUrl);
    if (!anyEnabled) return;
    probeBoth();
    const tunnelHealthy = !tunnelEnabled || tunnelReachable;
    const tsHealthy = !tsEnabled || tsReachable;
    if (tunnelHealthy && tsHealthy) return;
    const id = setInterval(probeBoth, CLIENT_PING_FAST_MS);
    return () => clearInterval(id);
  }, [tunnelEnabled, tunnelUrl, tunnelPublicUrl, tsEnabled, tsUrl, tunnelReachable, tsReachable]);

  // Client-side reachable only (server no longer probes; watchdog handles backend health).
  // Miss-debounce: only flip to false after N consecutive misses.
  const updateReachable = useCallback((_unused, clientRef, missRef, setter, everRef, everSetter) => {
    const reachable = clientRef.current;
    if (reachable) {
      missRef.current = 0;
      setter(true);
      if (!everRef.current) {
        everRef.current = true;
        everSetter(true);
      }
    } else {
      missRef.current += 1;
      if (missRef.current >= REACHABLE_MISS_THRESHOLD) setter(false);
    }
  }, []);

  // Trust user intent (settingsEnabled): UI stays "enabled" while watchdog restarts process
  const syncTunnelStatus = async () => {
    try {
      const statusRes = await fetch("/api/tunnel/status", { cache: "no-store" });
      if (!statusRes.ok) return;
      const data = await statusRes.json();
      const tEnabled = data.tunnel?.settingsEnabled ?? data.tunnel?.enabled ?? false;
      const tUrl = data.tunnel?.tunnelUrl || "";
      setTunnelUrl(tUrl);
      setTunnelPublicUrl(data.tunnel?.publicUrl || "");
      setTunnelEnabled(tEnabled);
      updateReachable(null, tunnelClientReachableRef, tunnelMissRef, setTunnelReachable, tunnelEverReachableRef, setTunnelEverReachable);

      const tsEn = data.tailscale?.settingsEnabled ?? data.tailscale?.enabled ?? false;
      const tsUrlVal = data.tailscale?.tunnelUrl || "";
      setTsUrl(tsUrlVal);
      setTsEnabled(tsEn);
      updateReachable(null, tsClientReachableRef, tsMissRef, setTsReachable, tsEverReachableRef, setTsEverReachable);
    } catch { /* ignore poll errors */ }
  };

  const loadSettings = async () => {
    setTunnelChecking(true);
    try {
      const [settingsData, statusRes] = await Promise.all([
        useSettingsStore.getState().fetchSettings(),
        fetch("/api/tunnel/status", { cache: "no-store" })
      ]);
      if (settingsData) {
        setRequireApiKey(settingsData.requireApiKey || false);
        const savedPrefix = settingsData.apiKeyPrefix || "";
        setApiKeyPrefix(savedPrefix && savedPrefix !== "sk-" ? savedPrefix.replace(/[^a-zA-Z0-9]/g, "") : "");
        setRequireLogin(settingsData.requireLogin !== false);
        setHasPassword(settingsData.hasPassword || false);
        setTunnelDashboardAccess(settingsData.tunnelDashboardAccess || false);
      }
      if (statusRes.ok) {
        const data = await statusRes.json();
        const tEnabled = data.tunnel?.settingsEnabled ?? data.tunnel?.enabled ?? false;
        const tUrl = data.tunnel?.tunnelUrl || "";
        setTunnelUrl(tUrl);
        setTunnelPublicUrl(data.tunnel?.publicUrl || "");
        setTunnelEnabled(tEnabled);
        updateReachable(null, tunnelClientReachableRef, tunnelMissRef, setTunnelReachable, tunnelEverReachableRef, setTunnelEverReachable);

        const tsEn = data.tailscale?.settingsEnabled ?? data.tailscale?.enabled ?? false;
        const tsUrlVal = data.tailscale?.tunnelUrl || "";
        setTsUrl(tsUrlVal);
        setTsEnabled(tsEn);
        updateReachable(null, tsClientReachableRef, tsMissRef, setTsReachable, tsEverReachableRef, setTsEverReachable);
      }
    } catch (error) {
      console.log("Error loading settings:", error);
    } finally {
      setTunnelChecking(false);
    }
  };

  const handleTunnelDashboardAccess = async (value) => {
    try {
      const updated = await useSettingsStore.getState().patchSettings({ tunnelDashboardAccess: value });
      if (updated) setTunnelDashboardAccess(value);
    } catch (error) {
      console.log("Error updating tunnelDashboardAccess:", error);
    }
  };

  const handleRequireApiKey = async (value) => {
    try {
      const updated = await useSettingsStore.getState().patchSettings({ requireApiKey: value });
      if (updated) setRequireApiKey(value);
    } catch (error) {
      console.log("Error updating requireApiKey:", error);
    }
  };

  const handleBulkEditApply = async (patch) => {
    const ids = Array.from(selectedKeyIds);
    const res = await fetch("/api/keys/bulk", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids, patch }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || "Failed to apply bulk changes");
    }
    if (data.missing && data.missing.length) {
      // Rows deleted elsewhere since the list loaded: drop them from the
      // selection so a second Apply does not keep reporting them.
      setSelectedKeyIds((prev) => {
        const next = new Set(prev);
        for (const id of data.missing) next.delete(id);
        return next;
      });
    }
    setShowBulkEdit(false);
    await fetchData();
  };

  const fetchData = async () => {
    try {
      const fetchKeys = async () => {
        const res = await fetch("/api/keys");
        if (!res.ok) return [];
        const data = await res.json();
        return data.keys || [];
      };

      const fetchProvidersAndAliases = async () => {
        try {
          const [providersRes, aliasesRes] = await Promise.all([
            fetch("/api/providers"),
            fetch("/api/models/alias"),
          ]);
          if (providersRes.ok) {
            const pData = await providersRes.json();
            setActiveProviders(pData.connections || []);
          }
          if (aliasesRes.ok) {
            const aData = await aliasesRes.json();
            setModelAliases(aData.aliases || {});
          }
        } catch (e) {
          console.error("Error fetching providers/aliases:", e);
        }
      };

      fetchProvidersAndAliases();

      let existing = await fetchKeys();
      // Auto-provision a default key for first-time users so the endpoint works out of the box.
      if (existing.length === 0 && !defaultKeyProvisionInFlight) {
        defaultKeyProvisionInFlight = true;
        try {
          const createRes = await fetch("/api/keys", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: "Default Keys" }),
          });
          if (createRes.ok) existing = await fetchKeys();
        } catch { /* fall through to empty render */ }
        finally { defaultKeyProvisionInFlight = false; }
      }
      setKeys(existing);
    } catch (error) {
      console.log("Error fetching data:", error);
    } finally {
      setLoading(false);
    }
  };

  // u2500u2500u2500 Cloudflare Tunnel handlers
  // Ping tunnel health until reachable. Race multiple URLs (shortlink + direct) - 1 OK is enough.
  const pingTunnelHealth = async (...urls) => {
    setTunnelLoading(true);
    setTunnelProgress("Waiting for tunnel ready...");
    const targets = urls.filter(Boolean).map((u) => `${u}/api/health`);
    const start = Date.now();
    while (Date.now() - start < TUNNEL_PING_MAX_MS) {
      await new Promise((r) => setTimeout(r, TUNNEL_PING_INTERVAL_MS));
      const ok = await Promise.any(targets.map(async (h) => {
        const p = await fetch(h, { mode: "cors", cache: "no-store" });
        if (p.ok) return true;
        throw new Error("not ready");
      })).catch(() => false);
      if (ok) {
        setTunnelEnabled(true);
        setTunnelLoading(false);
        setTunnelProgress("");
        return true;
      }
      // Every 5 pings (~10s), check if backend process still alive
      if ((Date.now() - start) % 10000 < TUNNEL_PING_INTERVAL_MS) {
        try {
          const statusRes = await fetch("/api/tunnel/status");
          if (statusRes.ok) {
            const status = await statusRes.json();
            if (!status.tunnel?.enabled) {
              setTunnelStatus({ type: "error", message: "Tunnel process stopped unexpectedly." });
              setTunnelLoading(false);
              setTunnelProgress("");
              return false;
            }
          }
        } catch { /* ignore */ }
      }
    }
    setTunnelStatus({ type: "error", message: "Tunnel created but not reachable. Please try again." });
    setTunnelLoading(false);
    setTunnelProgress("");
    return false;
  };

  const handleEnableTunnel = async () => {
    setShowEnableTunnelModal(false);
    setTunnelLoading(true);
    setTunnelStatus(null);
    setTunnelProgress("Creating tunnel...");

    // Poll download progress while enable request is pending
    let polling = true;
    const pollProgress = async () => {
      while (polling) {
        try {
          const r = await fetch("/api/tunnel/status");
          if (r.ok) {
            const s = await r.json();
            if (s.download?.downloading) {
              setTunnelProgress(`Downloading cloudflared... ${s.download.progress}%`);
            } else if (polling) {
              setTunnelProgress("Creating tunnel...");
            }
          }
        } catch { /* ignore */ }
        await new Promise((r) => setTimeout(r, 1000));
      }
    };
    pollProgress();

    try {
      const res = await fetch("/api/tunnel/enable", { method: "POST" });
      polling = false;
      const data = await res.json();
      if (!res.ok) {
        setTunnelStatus({ type: "error", message: data.error || "Failed to enable tunnel" });
        return;
      }

      const url = data.tunnelUrl;
      if (!url) {
        setTunnelStatus({ type: "error", message: "No tunnel URL returned" });
        return;
      }

      setTunnelUrl(url);
      setTunnelPublicUrl(data.publicUrl || "");
      await pingTunnelHealth(data.publicUrl, url);
    } catch (error) {
      setTunnelStatus({ type: "error", message: error.message });
    } finally {
      polling = false;
      setTunnelLoading(false);
      setTunnelProgress("");
    }
  };

  const handleDisableTunnel = async () => {
    setTunnelLoading(true);
    setTunnelStatus(null);
    try {
      const res = await fetch("/api/tunnel/disable", { method: "POST" });
      const data = await res.json();
      if (res.ok) {
        setTunnelEnabled(false);
        setTunnelUrl("");
        setShowDisableTunnelModal(false);
        setTunnelStatus({ type: "success", message: "Tunnel disabled" });
      } else {
        setTunnelStatus({ type: "error", message: data.error || "Failed to disable tunnel" });
      }
    } catch (error) {
      setTunnelStatus({ type: "error", message: error.message });
    } finally {
      setTunnelLoading(false);
    }
  };

  // u2500u2500u2500 Tailscale handlers
  const checkTailscaleInstalled = async () => {
    setTsInstalled(null);
    try {
      const res = await fetch("/api/tunnel/tailscale-check");
      if (res.ok) {
        const data = await res.json();
        setTsInstalled(data.installed);
        return data;
      }
    } catch { /* ignore */ }
    setTsInstalled(false);
    return { installed: false };
  };

  const handleInstallTailscale = async () => {
    setTsInstalling(true);
    setTsStatus(null);
    setTsInstallLog([]);
    try {
      const res = await fetch("/api/tunnel/tailscale-install", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sudoPassword: tsSudoPassword }),
      });
      setTsSudoPassword("");

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split("\n\n");
        buffer = parts.pop() || "";
        for (const part of parts) {
          const lines = part.split("\n");
          let event = "progress";
          let data = null;
          for (const line of lines) {
            if (line.startsWith("event: ")) event = line.slice(7).trim();
            if (line.startsWith("data: ")) {
              try { data = JSON.parse(line.slice(6)); } catch { /* skip */ }
            }
          }
          if (!data) continue;
          if (event === "progress") {
            setTsInstallLog((prev) => [...prev.slice(-50), data.message]);
          } else if (event === "done") {
            setTsInstalled(true);
            setTsInstalling(false);
            setShowTsModal(false);
            handleConnectTailscale();
            return;
          } else if (event === "error") {
            setTsStatus({ type: "error", message: data.error || "Install failed" });
          }
        }
      }
    } catch (e) {
      setTsStatus({ type: "error", message: e.message });
    } finally {
      setTsInstalling(false);
    }
  };

  // Ping Tailscale health until reachable
  const pingTsHealth = async (url) => {
    setTsProgress("Waiting for Tailscale ready...");
    const healthUrl = `${url}/api/health`;
    const start = Date.now();
    while (Date.now() - start < TUNNEL_PING_MAX_MS) {
      await new Promise((r) => setTimeout(r, TUNNEL_PING_INTERVAL_MS));
      try {
        const ping = await fetch(healthUrl, { mode: "no-cors", cache: "no-store" });
        if (ping.ok || ping.type === "opaque") return true;
      } catch { /* not ready yet */ }
    }
    return false;
  };

  // Show inline login button instead of auto-opening popup (browsers block popups
  // opened after async work because the user gesture is lost).
  const requestUserAuth = (url, label) => {
    setTsAuthUrl(url);
    setTsAuthLabel(label);
  };

  const clearUserAuth = () => {
    setTsAuthUrl("");
    setTsAuthLabel("");
  };

  const handleConnectTailscale = async () => {
    setShowTsModal(false);
    setTsConnecting(true);
    setTsLoading(true);
    setTsStatus(null);
    setTsProgress("Connecting...");
    clearUserAuth();
    try {
      const res = await fetch("/api/tunnel/tailscale-enable", { method: "POST" });
      const data = await res.json();

      if (res.ok && data.success) {
        setTsUrl(data.tunnelUrl || "");
        const reachable = await pingTsHealth(data.tunnelUrl);
        setTsEnabled(true);
        setTsStatus(reachable ? null : { type: "warning", message: "Connected but not reachable yet." });
        return;
      }

      if (data.needsLogin && data.authUrl) {
        requestUserAuth(data.authUrl, "Open Login Page");
        setTsProgress("Login required - click \"Open Login Page\" to continue");
        for (let i = 0; i < 40; i++) {
          await new Promise((r) => setTimeout(r, 3000));
          try {
            const r2 = await fetch("/api/tunnel/tailscale-check");
            if (r2.ok) {
              const check = await r2.json();
              if (check.loggedIn) {
                clearUserAuth();
                setTsProgress("Starting funnel...");
                const res2 = await fetch("/api/tunnel/tailscale-enable", { method: "POST" });
                const data2 = await res2.json();
                if (res2.ok && data2.success) {
                  setTsUrl(data2.tunnelUrl || "");
                  const ok2 = await pingTsHealth(data2.tunnelUrl);
                  setTsEnabled(true);
                  setTsStatus(ok2 ? null : { type: "warning", message: "Connected but not reachable yet." });
                } else if (data2.funnelNotEnabled && data2.enableUrl) {
                  await pollFunnelEnable(data2.enableUrl);
                } else {
                  setTsStatus({ type: "error", message: data2.error || "Failed to start funnel" });
                }
                return;
              }
            }
          } catch { /* retry */ }
        }
        clearUserAuth();
        setTsStatus({ type: "error", message: "Login timed out. Please try again." });
        return;
      }

      if (data.funnelNotEnabled && data.enableUrl) {
        await pollFunnelEnable(data.enableUrl);
        return;
      }

      setTsStatus({ type: "error", message: data.error || "Failed to connect" });
    } catch (error) {
      setTsStatus({ type: "error", message: error.message });
    } finally {
      setTsLoading(false);
      setTsConnecting(false);
      setTsProgress("");
      clearUserAuth();
    }
  };

  const pollFunnelEnable = async (enableUrl) => {
    requestUserAuth(enableUrl, "Open Funnel Settings");
    setTsProgress("Click \"Open Funnel Settings\" to enable Funnel...");
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      try {
        const res = await fetch("/api/tunnel/tailscale-enable", { method: "POST" });
        const data = await res.json();
        if (res.ok && data.success) {
          clearUserAuth();
          setTsUrl(data.tunnelUrl || "");
          const ok3 = await pingTsHealth(data.tunnelUrl);
          setTsEnabled(true);
          setTsStatus(ok3 ? null : { type: "warning", message: "Connected but not reachable yet." });
          return;
        }
        if (data.funnelNotEnabled) continue;
        if (data.error) {
          clearUserAuth();
          setTsStatus({ type: "error", message: data.error });
          return;
        }
      } catch { /* retry */ }
    }
    clearUserAuth();
    setTsStatus({ type: "error", message: "Timed out waiting for Funnel to be enabled." });
  };

  const handleDisableTailscale = async () => {
    setTsLoading(true);
    setTsStatus(null);
    try {
      const res = await fetch("/api/tunnel/tailscale-disable", { method: "POST" });
      const data = await res.json();
      if (res.ok) {
        setTsEnabled(false);
        setTsUrl("");
        setShowDisableTsModal(false);
        setTsStatus({ type: "success", message: "Tailscale disabled" });
      } else {
        setTsStatus({ type: "error", message: data.error || "Failed to disable Tailscale" });
      }
    } catch (e) {
      setTsStatus({ type: "error", message: e.message });
    } finally {
      setTsLoading(false);
    }
  };

  const handleOpenTsModal = async () => {
    setTsStatus(null);
    setTsInstallLog([]);
    const data = await checkTailscaleInstalled();
    if (data?.installed && data?.hasCachedPassword) {
      handleConnectTailscale();
    } else {
      setShowTsModal(true);
    }
  };

  const parseAllowedModelsList = (str) => {
    if (!str || str.trim() === "*" || str.trim() === "") return [];
    return str
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  };

  const setAllowedModelsList = (target, list) => {
    const joined = list.length === 0 ? "*" : list.join(", ");
    if (target === "create") setNewKeyAllowedModels(joined);
    else if (target === "edit") setEditAllowedModels(joined);
  };

  const currentAllowedModels = (target) =>
    parseAllowedModelsList(target === "create" ? newKeyAllowedModels : target === "edit" ? editAllowedModels : "");

  // Functional updates: the modal fires many onSelect calls in one tick
  // (provider group-header click, "Select all"), and a closure read would give
  // every call the same stale list, so only the last model would survive.
  const addAllowedModel = (target, modelVal) => {
    if (!modelVal) return;
    const setter = target === "create" ? setNewKeyAllowedModels : setEditAllowedModels;
    setter((prev) => {
      const list = parseAllowedModelsList(prev);
      if (list.includes(modelVal)) return prev;
      return [...list, modelVal].join(", ");
    });
  };

  const removeAllowedModel = (target, modelVal) => {
    if (!modelVal) return;
    const setter = target === "create" ? setNewKeyAllowedModels : setEditAllowedModels;
    setter((prev) => parseAllowedModelsList(prev).filter((m) => m !== modelVal).join(", ") || "*");
  };

  // The picker modal serves whichever form opened it, so it routes by pickerTarget.
  const handleSelectModelForPicker = (model) => addAllowedModel(pickerTarget, model?.value);
  const handleDeselectModelForPicker = (model) => removeAllowedModel(pickerTarget, model?.value);


  const closeAddModal = () => {
    setShowAddModal(false);
    setNewKeyName("");
    setApiKeyPrefix("");
  };

  useEffect(() => {
    // Groups live in the DB (kv scope "apiKeyGroups", carried by DB backups);
    // the old localStorage registry migrates up once, then is dropped.
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/keys/groups", { cache: "no-store" });
        if (!res.ok) throw new Error(`groups ${res.status}`);
        const data = await res.json();
        const serverGroups = Array.isArray(data.groups) ? data.groups : [];
        let localGroups = [];
        try {
          const raw = localStorage.getItem("9router.apiKeyGroups");
          localGroups = raw ? JSON.parse(raw) || [] : [];
        } catch {}
        // One-time migration: only an EMPTY server registry adopts the browser
        // list, so a stale browser cache can never resurrect deleted groups.
        if (!serverGroups.length && localGroups.length) {
          if (!cancelled) { groupRegistryRef.current = [...localGroups].sort(); setGroupRegistry(groupRegistryRef.current); }
          await fetch("/api/keys/groups", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ groups: localGroups }),
          }).catch(() => {});
          localStorage.removeItem("9router.apiKeyGroups");
          return;
        }
        if (!cancelled) { groupRegistryRef.current = serverGroups; setGroupRegistry(serverGroups); }
      } catch {
        // Server unreachable — fall back to the browser cache if present.
        try {
          const raw = localStorage.getItem("9router.apiKeyGroups");
          if (raw && !cancelled) { groupRegistryRef.current = JSON.parse(raw) || []; setGroupRegistry(groupRegistryRef.current); }
        } catch {}
      }
    })();
    return () => { cancelled = true; };
  }, []);

  const persistGroups = (next) => {
    // Accept a list or an updater; resolve against the ref, not the render
    // closure — two renames in one Manage-session must not overwrite each
    // other with stale snapshots (the second used to revert the first).
    const list = typeof next === "function" ? next(groupRegistryRef.current) : next;
    groupRegistryRef.current = list;
    setGroupRegistry(list);
    // Server is the source of truth (DB backups carry the kv scope);
    // localStorage stays as an offline fallback cache only.
    return fetch("/api/keys/groups", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ groups: list }),
    }).then((res) => {
      if (!res.ok) throw new Error(`groups ${res.status}`);
      return list;
    }).catch((err) => {
      try { localStorage.setItem("9router.apiKeyGroups", JSON.stringify(list)); } catch {}
      throw err;
    });
  };

  const createGroup = async () => {
    const name = ((await uiPrompt("New group name")) || "").trim();
    if (!name) return;
    const next = [...new Set([...groupRegistry, name])].sort();
    persistGroups(next);
    setKeyGroupFilter(name);
  };

  const moveKeyToGroup = async (key, group) => {
    setGroupMenuFor(null);
    try {
      const res = await fetch(`/api/keys/${key.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ group }),
      });
      if (!res.ok) throw new Error("Failed to move key");
      await fetchData();
    } catch (err) {
      alert(err.message);
    }
  };

  const keyGroupOptions = [...new Set([...groupRegistry, ...keys.map((k) => (k.group || "").trim()).filter(Boolean)])].sort();
  const visibleKeyList = keys.filter((k) => {
    if (keyGroupFilter === "__all") return true;
    const g = (k.group || "").trim();
    return keyGroupFilter === "" ? !g : g === keyGroupFilter;
  });

  const handleCreateKey = async () => {
    if (!newKeyName.trim()) return;
 const trimmedName = newKeyName.trim();
 if (keys.some((k) => k.name === trimmedName)) {
 alert(`A key named "${trimmedName}" already exists. Use a different name.`);
 return;
 }

    const limitNum = newKeyLimit ? Number(newKeyLimit) : 0;
    let finalReset = "never";
    if (limitNum > 0) {
      finalReset = newKeyReset === "custom" ? (newKeyCustomReset.trim() || "never") : newKeyReset;
    }

    if (newKeyLimitKind === "tokens" && creatorTokenLimit > 0 && limitNum > creatorTokenLimit) {
      alert(`Token limit cannot exceed your maximum (${creatorTokenLimit}).`);
      return;
    }

    try {
      const res = await fetch("/api/keys", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: newKeyName,
          group: newKeyGroup.trim(),
          prefix: apiKeyPrefix.trim() ? apiKeyPrefix.trim().replace(/[^a-zA-Z0-9]/g, "") : undefined,
          limitKind: newKeyLimitKind,
          tokenLimit: newKeyLimitKind === "tokens" ? limitNum : 0,
          requestLimit: newKeyLimitKind === "requests" ? limitNum : 0,
          dailyCostLimit: newKeyLimitKind === "cost" ? limitNum : 0,
          resetInterval: finalReset,
          allowedModels: newKeyAllowedModels.trim() || "*",
          rpmLimit: newKeyRpm ? Number(newKeyRpm) : 0,
          tpmLimit: newKeyTpm ? Number(newKeyTpm) : 0,
          expiresAt: newKeyExpiresAt || null,
          permissions: permissionsToSave(newKeyPermissions),
        }),
      });
      const data = await res.json();

      if (res.ok) {
        setCreatedKey(data.key);
        await fetchData();
        setNewKeyName("");
        setNewKeyGroup("");
        setNewKeyLimit("");
        setNewKeyReset("never");
        setNewKeyCustomReset("");
        setNewKeyAllowedModels("*");
        setNewKeyRpm("");
        setNewKeyTpm("");
        setNewKeyLimitKind("tokens");
        setShowAddModal(false);
        setNewKeyExpiresAt("");
        setNewKeyPermissions(EMPTY_PERMISSIONS);
 } else {
 alert(data?.error || "Failed to create key");
 }
    } catch (error) {
      console.log("Error creating key:", error);
    }
  };

 const handleDuplicateKey = (sourceKey) => {
 // Suggest a unique name like "X (copy)" / "X (copy 2)"
 let base = `${sourceKey.name} (copy)`;
 let candidate = base;
 let n = 2;
 while (keys.some((k) => k.name === candidate)) {
 candidate = `${base} ${n}`;
 n += 1;
 }
 setNewKeyName(candidate);
 setNewKeyLimitKind(limitKindOf(sourceKey));
 setNewKeyLimit(limitCapOf(sourceKey) ? String(limitCapOf(sourceKey)) : "");
 const resVal = sourceKey.resetInterval || "never";
 if (["never", "5h", "7d", "14d", "30d"].includes(resVal)) {
 setNewKeyReset(resVal);
 setNewKeyCustomReset("");
 } else {
 setNewKeyReset("custom");
 setNewKeyCustomReset(resVal);
 }
 setNewKeyAllowedModels(sourceKey.allowedModels || "*");
 setNewKeyRpm(sourceKey.rpmLimit ? String(sourceKey.rpmLimit) : "");
 setNewKeyTpm(sourceKey.tpmLimit ? String(sourceKey.tpmLimit) : "");
 setNewKeyExpiresAt(sourceKey.expiresAt || "");
 setNewKeyPermissions(sourceKey.permissions || EMPTY_PERMISSIONS);
 setShowAddModal(true);
 };

  const handleUpdateKeyQuota = async (id, data) => {
    try {
      const res = await fetch(`/api/keys/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      });
      if (res.ok) {
        await fetchData();
        setEditingKey(null);
      } else {
        const errBody = await res.json().catch(() => ({}));
        alert(errBody?.error || "Failed to update key");
      }
    } catch (error) {
      console.log("Error updating key:", error);
    }
  };

  // The edit modal collects many fields; the payload is assembled here so the
  // button stays a one-liner and every field is written in one place.
  const handleSaveEditedKey = () => {
    if (!editingKey) return;
    const limitNum = editLimit ? Number(editLimit) : 0;
    const finalReset = limitNum > 0
      ? (editReset === "custom" ? (editCustomReset.trim() || "never") : editReset)
      : "never";

    handleUpdateKeyQuota(editingKey.id, {
      name: editName.trim() || editingKey.name,
      group: editGroup.trim(),
      limitKind: editLimitKind,
      tokenLimit: editLimitKind === "tokens" ? limitNum : 0,
      requestLimit: editLimitKind === "requests" ? limitNum : 0,
      dailyCostLimit: editLimitKind === "cost" ? limitNum : 0,
      resetInterval: finalReset,
      allowedModels: editAllowedModels.trim() || "*",
      rpmLimit: editRpm ? Number(editRpm) : 0,
      tpmLimit: editTpm ? Number(editTpm) : 0,
      expiresAt: editExpiresAt || null,
      permissions: permissionsToSave(editPermissions),
    });
  };

  const handleToggleKeyActive = async (key, isActive) => {
    const previous = key.isActive !== false;
    setKeys((prev) => prev.map((k) => (k.id === key.id ? { ...k, isActive } : k)));
    try {
      const res = await fetch(`/api/keys/${key.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isActive }),
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        alert(errBody?.error || "Failed to update the key state.");
        setKeys((prev) => prev.map((k) => (k.id === key.id ? { ...k, isActive: previous } : k)));
      return;
    }
    } catch (error) {
      console.log("Error updating key state:", error);
      setKeys((prev) => prev.map((k) => (k.id === key.id ? { ...k, isActive: previous } : k)));
    }
    await fetchData();
  };

  const handleManualResetUsage = async (key) => {
    setConfirmState({
      title: "Reset Token Usage",
      message: `Reset used tokens for "${key.name}" back to 0?`,
      onConfirm: async () => {
        setConfirmState(null);
        await handleUpdateKeyQuota(key.id, {
          usedTokens: 0,
          lastResetAt: new Date().toISOString(),
        });
      },
    });
  };

  const handleDeleteKey = async (id) => {
    setConfirmState({
      title: "Delete API Key",
      message: "Delete this API key?",
      onConfirm: async () => {
        setConfirmState(null);
        try {
          const res = await fetch(`/api/keys/${id}`, { method: "DELETE" });
          if (res.ok) {
            setKeys(keys.filter((k) => k.id !== id));
            setVisibleKeys(prev => {
              const next = new Set(prev);
              next.delete(id);
              return next;
            });
          } else {
            const errBody = await res.json().catch(() => null);
            alert(errBody?.error || "Delete failed");
          }
        } catch (error) {
          console.log("Error deleting key:", error);
        }
      }
    });
  };

  const maskKey = (fullKey) => {
    if (!fullKey || fullKey.length <= 10) return fullKey || "";
    return fullKey.slice(0, 6) + "•".repeat(fullKey.length - 10) + fullKey.slice(-4);
  };

  const toggleKeyVisibility = (keyId) => {
    setVisibleKeys(prev => {
      const next = new Set(prev);
      if (next.has(keyId)) next.delete(keyId);
      else next.add(keyId);
      return next;
    });
  };

  // Small "who made this key" label under the key name. The server resolves the
  // creator to a name, so the raw creator key never has to travel to the browser;
  // the same wording rules live in one helper so both key pages read alike.
  const creatorLabelFor = (key) => {
    const creator = key?.createdByName || "";
    if (creator) return `Created by ${creator}`;
    if (key?.createdBy === "dashboard") return "Created by dashboard";
    return "";
  };

  // Public base for every copy-paste snippet: env override wins, otherwise the
  // origin this dashboard is served from (localhost, own domain, or tunnel host).
  const [baseUrl] = useState(() => {
    const origin = resolveRouterOrigin("");
    return origin ? `${origin}/v1` : "/v1";
  });

  if (loading) {
    return (
      <div className="flex flex-col gap-8">
        <CardSkeleton />
        <CardSkeleton />
      </div>
    );
  }

  const currentEndpoint = baseUrl;

  return (
    <div className="flex flex-col gap-6">
      {/* Full-width hero, then the two readout tiles on their own row: the
          hero never shares a track with the tiles, so the heading and the
          counters keep the same width at every breakpoint. */}
      <section className="grid min-w-0 gap-3 lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
        <div className="relative overflow-hidden rounded-xl border border-[var(--color-border-subtle)] bg-[var(--color-surface)] px-6 py-6">
          <p className="text-[10.5px] font-semibold uppercase leading-none tracking-[0.16em] text-[var(--color-text-subtle)]">
            Traffic desk
          </p>
          <h3 className="mt-3 max-w-[22ch] text-[24px] font-semibold leading-[1.2] tracking-[-0.02em] text-[var(--color-text-main)]">
            One address your clients call.
          </h3>
          <p className="mt-3 max-w-[46ch] text-[13px] leading-relaxed text-[var(--color-text-muted)]">
            Set the URL, decide whether requests need a key, and issue scoped credentials.
          </p>
          <div className="mt-5 flex flex-wrap gap-2">
            <span className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-2)] px-3 font-mono text-[11px] font-semibold text-[var(--color-text-main)]">
              <span className="material-symbols-outlined text-[14px] text-[var(--color-brand-400)]">link</span>
              {currentEndpoint}
            </span>
            <span className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-[11px] font-semibold ${requireApiKey ? "bg-[color-mix(in_srgb,var(--color-brand-500)_16%,transparent)] text-[var(--color-brand-300)]" : "bg-[var(--color-surface-2)] text-[var(--color-text-muted)]"}`}>
              <span className="material-symbols-outlined text-[14px]">{requireApiKey ? "key" : "lock_open"}</span>
              {requireApiKey ? "key required" : "open mode"}
            </span>
          </div>
        </div>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-1">
          <div className="flex items-center gap-4 rounded-xl border border-[var(--color-border-subtle)] bg-[var(--color-surface)] px-5 py-4">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-[color-mix(in_srgb,var(--color-brand-500)_16%,transparent)] text-[var(--color-brand-300)]">
              <span className="material-symbols-outlined text-[20px]">vpn_key</span>
            </span>
            <span className="min-w-0">
              <strong className="block text-[24px] font-semibold leading-none tabular-nums text-[var(--color-text-main)]">{keys.length}</strong>
              <span className="mt-1 block text-[12px] text-[var(--color-text-muted)]">access keys issued</span>
            </span>
          </div>
          <div className="flex items-center gap-4 rounded-xl border border-[var(--color-border-subtle)] bg-[var(--color-surface)] px-5 py-4">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-[var(--color-surface-2)] text-[var(--color-text-muted)]">
              <span className="material-symbols-outlined text-[20px]">speed</span>
            </span>
            <span className="min-w-0">
              <strong className="block truncate text-[14px] font-semibold leading-tight text-[var(--color-text-main)]">
                {requireApiKey ? "Unkeyed requests rejected" : "Key checks optional"}
              </strong>
              <span className="mt-1 block text-[12px] text-[var(--color-text-muted)]">request gate policy</span>
            </span>
          </div>
        </div>
      </section>
      {/* Host statistics (RAM / storage / CPU / uptime) */}
      <HostStatsCard />
      {/* Endpoint Card */}
      <Card>
        <h2 className="text-lg font-semibold mb-4 flex items-center gap-2">
          <span className="material-symbols-outlined text-primary">hub</span>
          Connection Addresses
        </h2>

        {/* Endpoint rows */}
        <div className="flex flex-col gap-2">
          {/* Local */}
          <EndpointRow
            label="Local"
            url={currentEndpoint}
            copyId="local_url"
            copied={copied}
            onCopy={copy}
          />
          {/* Exposure rows stay with the administrator: a key-signed session only
              manages keys, it never republishes the endpoint. */}
          {!isApiKeyUser && (
          <>
          {/* Cloudflare Tunnel */}
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <span className={`text-xs font-mono px-1.5 py-0.5 rounded shrink-0 min-w-[88px] max-w-[140px] truncate text-center ${
              tunnelEnabled ? "bg-primary/10 text-primary" : "bg-surface-2 text-text-muted"
            }`}>Tunnel</span>
            {tunnelEnabled && !tunnelLoading && tunnelReachable ? (
              <>
                <Input value={`${tunnelPublicUrl || tunnelUrl}/v1`} readOnly className="flex-1 min-w-0 font-mono text-sm" inputClassName="truncate" />
                <button
                  onClick={() => copy(`${tunnelPublicUrl || tunnelUrl}/v1`, "tunnel_url")}
                  className="p-2 hover:bg-black/5 dark:hover:bg-white/5 rounded text-text-muted hover:text-primary transition-colors shrink-0"
                >
                  <span className="material-symbols-outlined text-[18px]">{copied === "tunnel_url" ? "task_alt" : "file_copy"}</span>
                </button>
                <button
                  onClick={() => setShowDisableTunnelModal(true)}
                  className="p-2 hover:bg-red-500/10 rounded text-red-500 transition-colors shrink-0"
                  title="Disable Tunnel"
                >
                  <span className="material-symbols-outlined text-[18px]">toggle_on</span>
                </button>
              </>
            ) : tunnelEnabled && !tunnelLoading && !tunnelReachable ? (
              <>
                <div className="min-w-0 flex-1 flex items-center gap-2 px-3 py-1.5 rounded border border-amber-300 dark:border-amber-800 bg-amber-500/5 text-sm text-amber-600 dark:text-amber-400">
                  <span className="material-symbols-outlined animate-spin text-sm">sync</span>
                  {tunnelEverReachable ? "Tunnel reconnecting..." : "Tunnel checking..."}
                </div>
                <button
                  onClick={() => setShowDisableTunnelModal(true)}
                  className="p-2 hover:bg-red-500/10 rounded text-red-500 transition-colors shrink-0"
                  title="Disable Tunnel"
                >
                  <span className="material-symbols-outlined text-[18px]">toggle_on</span>
                </button>
              </>
            ) : tunnelLoading ? (
              <>
                <div className="min-w-0 flex-1 flex items-center gap-2 px-3 py-1.5 rounded border border-border bg-input text-sm text-text-muted">
                  <span className="material-symbols-outlined animate-spin text-sm">sync</span>
                  {tunnelProgress || "Creating tunnel..."}
                </div>
                <button
                  onClick={() => { setTunnelLoading(false); setTunnelProgress(""); }}
                  className="p-2 hover:bg-red-500/10 rounded text-red-500 transition-colors shrink-0"
                  title="Stop"
                >
                  <span className="material-symbols-outlined text-[18px]">toggle_on</span>
                </button>
              </>
            ) : tunnelStatus?.type === "error" ? (
              <>
                <div className="min-w-0 flex-1 flex items-center gap-2 px-3 py-1.5 rounded border border-red-300 dark:border-red-800 bg-red-500/5 text-sm text-red-600 dark:text-red-400">
                  <span className="material-symbols-outlined text-sm">report</span>
                  {tunnelStatus.message}
                </div>
                <Button size="sm" icon="cloud_sync" onClick={() => setShowEnableTunnelModal(true)}>Enable</Button>
              </>
            ) : tunnelChecking ? (
              <>
                <div className="min-w-0 flex-1 flex items-center gap-2 px-3 py-1.5 rounded border border-border bg-input text-sm text-text-muted">
                  <span className="material-symbols-outlined animate-spin text-sm">sync</span>
                  Checking...
                </div>
                <button
                  onClick={() => setTunnelChecking(false)}
                  className="p-2 hover:bg-red-500/10 rounded text-red-500 transition-colors shrink-0"
                  title="Stop"
                >
                  <span className="material-symbols-outlined text-[18px]">toggle_on</span>
                </button>
              </>
            ) : (
              <Button
                size="sm"
                icon="cloud_sync"
                onClick={() => {
                  if (!requireApiKey) {
                    setTunnelStatus({ type: "error", message: "Security required: Enable \"Require API key\" before activating the tunnel." });
                    return;
                  }
                  setShowEnableTunnelModal(true);
                }}
              >
                Enable
              </Button>
            )}
          </div>
          {/* Tailscale */}
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <span className={`text-xs font-mono px-1.5 py-0.5 rounded shrink-0 min-w-[88px] max-w-[140px] truncate text-center ${
              tsEnabled ? "bg-primary/10 text-primary" : "bg-surface-2 text-text-muted"
            }`}>Tailscale</span>
            {tsEnabled && !tsLoading && tsReachable ? (
              <>
                <Input value={`${tsUrl}/v1`} readOnly className="flex-1 min-w-0 font-mono text-sm" inputClassName="truncate" />
                <button
                  onClick={() => copy(`${tsUrl}/v1`, "ts_url")}
                  className="p-2 hover:bg-black/5 dark:hover:bg-white/5 rounded text-text-muted hover:text-primary transition-colors shrink-0"
                >
                  <span className="material-symbols-outlined text-[18px]">{copied === "ts_url" ? "task_alt" : "file_copy"}</span>
                </button>
                <button
                  onClick={() => setShowDisableTsModal(true)}
                  className="p-2 hover:bg-red-500/10 rounded text-red-500 transition-colors shrink-0"
                  title="Disable Tailscale"
                >
                  <span className="material-symbols-outlined text-[18px]">toggle_on</span>
                </button>
              </>
            ) : tsEnabled && !tsLoading && !tsReachable ? (
              <>
                <div className="min-w-0 flex-1 flex items-center gap-2 px-3 py-1.5 rounded border border-amber-300 dark:border-amber-800 bg-amber-500/5 text-sm text-amber-600 dark:text-amber-400">
                  <span className="material-symbols-outlined animate-spin text-sm">sync</span>
                  {tsEverReachable ? "Tailscale reconnecting..." : "Tailscale checking..."}
                </div>
                <button
                  onClick={() => setShowDisableTsModal(true)}
                  className="p-2 hover:bg-red-500/10 rounded text-red-500 transition-colors shrink-0"
                  title="Disable Tailscale"
                >
                  <span className="material-symbols-outlined text-[18px]">toggle_on</span>
                </button>
              </>
            ) : (tsLoading || tsConnecting) ? (
              <>
                <div className="min-w-0 flex-1 flex items-center gap-2 px-3 py-1.5 rounded border border-border bg-input text-sm text-text-muted">
                  <span className="material-symbols-outlined animate-spin text-sm">sync</span>
                  {tsProgress || "Connecting..."}
                </div>
                {tsAuthUrl && (
                  <Button
                    size="sm"
                    icon="launch"
                    onClick={() => window.open(tsAuthUrl, "tailscale_auth", "width=600,height=700,noopener,noreferrer")}
                  >
                    {tsAuthLabel || "Open"}
                  </Button>
                )}
                <button
                  onClick={() => { setTsLoading(false); setTsConnecting(false); setTsProgress(""); clearUserAuth(); }}
                  className="p-2 hover:bg-red-500/10 rounded text-red-500 transition-colors shrink-0"
                  title="Stop"
                >
                  <span className="material-symbols-outlined text-[18px]">toggle_on</span>
                </button>
              </>
            ) : tsStatus?.type === "error" ? (
              <>
                <div className="min-w-0 flex-1 flex items-center gap-2 px-3 py-1.5 rounded border border-red-300 dark:border-red-800 bg-red-500/5 text-sm text-red-600 dark:text-red-400">
                  <span className="material-symbols-outlined text-sm">report</span>
                  {tsStatus.message}
                </div>
                <Button size="sm" icon="vpn_key_off" onClick={handleOpenTsModal}>Enable</Button>
              </>
            ) : (
              <Button
                size="sm"
                icon="vpn_key_off"
                onClick={() => {
                  handleOpenTsModal();
                }}
                className="bg-linear-to-r from-emerald-600 to-teal-600 hover:from-emerald-700 hover:to-teal-700 text-white! [text-shadow:0_1px_1px_rgba(6,46,22,0.45)]"
              >
                Enable
              </Button>
            )}
          </div>
          </>
          )}
        </div>

        {/* Security warnings when tunnel or tailscale is active */}
        {!isApiKeyUser && (tunnelEnabled || tsEnabled) && (
          <div className="mt-4 flex flex-col gap-2">
            {!requireApiKey && (
              <SecurityWarning
                message="Require API key is disabled - your endpoint is publicly accessible without authentication."
                action={{ label: "Enable", href: "#require-api-key" }}
              />
            )}
          </div>
        )}

        {/* Tunnel dashboard access option */}
        {!isApiKeyUser && (tunnelEnabled || tsEnabled) && (
          <div className="mt-4 pt-4 border-t border-border flex flex-wrap items-center gap-3">
            <Toggle
              checked={tunnelDashboardAccess}
              className="flex-shrink-0"
              onChange={() => handleTunnelDashboardAccess(!tunnelDashboardAccess)}
            />
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <p className="font-medium text-sm">Allow dashboard access via tunnel</p>
              <Tooltip text="Open the dashboard through the tunnel or Tailscale URL (login still required), or keep it blocked when disabled" />
            </div>
          </div>
        )}
      </Card>

      {/* API Keys */}
      <Card id="require-api-key">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <h2 className="text-lg font-semibold flex items-center gap-2">
            <span className="material-symbols-outlined text-primary">key</span>
            Access Keys
          </h2>
          <Button icon="vpn_key" onClick={() => { setNewKeyGroup(keyGroupFilter && keyGroupFilter !== "__all" ? keyGroupFilter : ""); setShowAddModal(true); }}>
            Issue Key
          </Button>
        </div>

        {!isApiKeyUser && (
        <div className="flex flex-wrap items-center justify-between gap-3 pb-4 mb-4 border-b border-border">
          <div className="min-w-0 flex-1">
            <p className="font-bold">Reject unkeyed requests</p>
            <p className="text-sm text-text-muted">
              Enforce a valid access key on every incoming request.
            </p>
          </div>
          <Toggle
            checked={requireApiKey}
            className="flex-shrink-0"
            onChange={() => handleRequireApiKey(!requireApiKey)}
          />
        </div>
        )}

        {!isApiKeyUser && isRemoteHost && !requireApiKey && (
          <div className="mb-4 -mt-2">
            <SecurityWarning message="Endpoint is exposed without an API key." />
          </div>
        )}

        {!isApiKeyUser && selectedKeyIds.size > 1 && (
          // Bulk edit is a many-keys action, so it only offers itself once more
          // than one row is ticked: a single selection has its own editor on the
          // row and does not need a second path to the same three fields.
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-full border border-border-subtle bg-surface-2/70 py-1 pl-3 pr-1">
            <span className="flex items-center gap-2 text-xs text-text-muted">
              <span className="inline-flex min-w-[22px] items-center justify-center rounded-full bg-primary/15 px-1.5 py-0.5 text-[11px] font-semibold tabular-nums text-primary">
                {selectedKeyIds.size}
              </span>
              keys selected
            </span>
            <div className="flex items-center gap-0.5">
              {selectedKeyIds.size < keys.length && (
                <button
                  type="button"
                  onClick={() => setSelectedKeyIds(new Set(keys.map((k) => k.id)))}
                  className="rounded-full px-2.5 py-1.5 text-xs text-text-muted transition-colors hover:bg-surface hover:text-text-main"
                >
                  Select all {keys.length}
                </button>
              )}
              <button
                type="button"
                onClick={() => setSelectedKeyIds(new Set())}
                className="rounded-full px-2.5 py-1.5 text-xs text-text-muted transition-colors hover:bg-surface hover:text-text-main"
              >
                Clear
              </button>
              <Button size="sm" variant="primary" onClick={() => setShowBulkEdit(true)}>
                Edit
              </Button>
            </div>
          </div>
        )}

        {!isApiKeyUser && (
          <GroupChips
            groups={keyGroupOptions}
            active={keyGroupFilter}
            allLabel="All keys"
            showNone
            onSelect={setKeyGroupFilter}
            onCreate={(name) => {
              persistGroups((cur) => [...new Set([...cur, name])].sort());
              setKeyGroupFilter(name);
            }}
            onRename={async (from, to) => {
              try {
                await persistGroups((cur) => cur.map((g) => (g === from ? to : g)));
              } catch (err) {
                addNotification?.({ type: "error", title: "Error", message: `Failed to save the group registry: ${err?.message || err}` });
                return;
              }
              const affected = keys.filter((k) => (k.group || "").trim() === from);
              const results = await Promise.allSettled(affected.map((k) => fetch(`/api/keys/${k.id}`, {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ group: to }),
              })));
              const failed = results.filter((r) => r.status === "rejected" || r.value?.status === undefined || r.value?.status >= 400).length;
              if (failed) {
                addNotification?.({ type: "error", title: "Error", message: `Group renamed, but ${failed} key${failed === 1 ? "" : "s"} failed to move — reopen Manage groups and retry.` });
              }
              if (keyGroupFilter === from) setKeyGroupFilter(to);
              await fetchData();
            }}
            onDelete={async (name) => {
              if (!(await uiConfirm(`Delete group "${name}"? Keys stay, they just lose the group.`))) return;
              persistGroups((cur) => cur.filter((g) => g !== name));
              const affected = keys.filter((k) => (k.group || "").trim() === name);
              await Promise.all(affected.map((k) => fetch(`/api/keys/${k.id}`, {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ group: "" }),
              }).catch(() => {})));
              if (keyGroupFilter === name) setKeyGroupFilter("__all");
              await fetchData();
            }}
          />
        )}

        {keys.length === 0 ? (
          <div className="text-center py-12">
            <div className="inline-flex items-center justify-center w-16 h-16 rounded-full bg-primary/10 text-primary mb-4">
              <span className="material-symbols-outlined text-[32px]">key</span>
            </div>
            <p className="text-text-main font-bold mb-1">No access keys yet</p>
            <p className="text-sm text-text-muted mb-4">Issue a scoped key for your first client or integration.</p>
            <Button icon="vpn_key" onClick={() => { setNewKeyGroup(keyGroupFilter && keyGroupFilter !== "__all" ? keyGroupFilter : ""); setShowAddModal(true); }}>
              Issue Key
            </Button>
          </div>
        ) : (
          <div className="flex flex-col">
            {visibleKeyList.map((key) => (
              <div
                key={key.id}
                className={`group grid min-w-0 grid-cols-1 gap-3 border-b border-border/30 py-4 last:border-b-0 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center sm:gap-4 ${key.isActive === false ? "opacity-60" : ""}`}
              >
                <div className="flex items-start gap-3 min-w-0 flex-1">
                  {!isApiKeyUser && (
                    <input
                      type="checkbox"
                      checked={selectedKeyIds.has(key.id)}
                      onChange={() => {
                        setSelectedKeyIds((prev) => {
                          const next = new Set(prev);
                          if (next.has(key.id)) next.delete(key.id);
                          else next.add(key.id);
                          return next;
                        });
                      }}
                      className="size-4 accent-brand-500 shrink-0 mt-1"
                      aria-label={`Select ${key.name}`}
                    />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between sm:justify-start gap-2">
                      <p className="text-sm font-medium truncate min-w-0">{key.name}</p>
                      {/* Mobile-only toggle aligned with title */}
                      <div className="sm:hidden flex-shrink-0" title={key.isActive === false ? "Switch this key back on" : "Switch this key off"}>
                        <Toggle
                          size="sm"
                          checked={key.isActive !== false}
                          disabled={isOwnKey(key)}
                          onChange={(nextActive) => handleToggleKeyActive(key, nextActive)}
                        />
                      </div>
                    </div>
                    {creatorLabelFor(key) && (
                      <p className="text-xs text-text-muted truncate min-w-0">{creatorLabelFor(key)}</p>
                    )}
                    <div className="flex items-center gap-1.5 mt-1 min-w-0 max-w-full">
                      <code className="text-xs text-text-muted font-mono truncate min-w-0 max-w-[200px] sm:max-w-md">
                        {visibleKeys.has(key.id) ? key.key : maskKey(key.key)}
                      </code>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          onClick={() => toggleKeyVisibility(key.id)}
                          className="p-1 hover:bg-black/5 dark:hover:bg-white/5 rounded text-text-muted hover:text-primary transition-all"
                          title={visibleKeys.has(key.id) ? "Hide key" : "Show key"}
                        >
                          <span className="material-symbols-outlined text-[14px]">
                            {visibleKeys.has(key.id) ? "visibility_off" : "visibility"}
                          </span>
                        </button>
                        <button
                          onClick={() => copy(key.key, key.id)}
                          className="p-1 hover:bg-black/5 dark:hover:bg-white/5 rounded text-text-muted hover:text-primary transition-all"
                        >
                          <span className="material-symbols-outlined text-[14px]">
                            {copied === key.id ? "task_alt" : "file_copy"}
                          </span>
                        </button>
                      </div>
                    </div>
                    <p className="text-xs text-text-muted mt-1">
                      Created {new Date(key.createdAt).toLocaleDateString()}
                    </p>
                    <div className="flex flex-wrap items-center gap-1.5 mt-2">
                      {key.group && (
                        <span className="text-xs max-w-full truncate px-2 py-0.5 rounded bg-surface-2 text-text-muted font-medium">
                          Group: {key.group}
                        </span>
                      )}
                      <LimitBadge entry={key} />
                      {limitKindOf(key) !== "cost" && limitCapOf(key) > 0 && key.resetInterval && key.resetInterval !== "never" && (
                        <ResetCountdown resetInterval={key.resetInterval} lastResetAt={key.lastResetAt} />
                      )}
                      <span className="text-xs max-w-full truncate px-2 py-0.5 rounded bg-blue-500/10 text-blue-500 font-medium">
                        Scope: {key.allowedModels && key.allowedModels !== "*" ? key.allowedModels : "All models"}
                      </span>
                      {(key.rpmLimit > 0 || key.tpmLimit > 0) && (
                        <span className="text-xs max-w-full truncate px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-600 font-medium">
                          Rate: {key.rpmLimit > 0 ? `${key.rpmLimit} RPM` : ""}{key.rpmLimit > 0 && key.tpmLimit > 0 ? " · " : ""}{key.tpmLimit > 0 ? `${formatTokensNumber(key.tpmLimit)} TPM` : ""}
                        </span>
                      )}
                      {key.expiresAt && (() => {
                        const expDate = new Date(key.expiresAt);
                        const isExpired = expDate.getTime() < Date.now();
                        return (
                          <span className={`inline-flex items-center gap-1 text-xs max-w-full truncate px-2 py-0.5 rounded font-medium ${
                            isExpired
                              ? "bg-rose-500/15 text-rose-600 dark:text-rose-400 border border-rose-500/20"
                              : "bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/20"
                          }`}>
                            <span className="material-symbols-outlined text-[13px] leading-none">
                              {isExpired ? "event_busy" : "timer"}
                            </span>
                            {isExpired ? "Expired: " : "Expires: "}
                            {expDate.toLocaleDateString()} {expDate.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                          </span>
                        );
                      })()}
                    </div>
                  </div>
                </div>

                {/* Desktop action row */}
                <div className="hidden sm:flex flex-shrink-0 items-center gap-1.5">
                  <div
                    className="inline-flex items-center px-1"
                    title={key.isActive === false ? "Switch this key back on" : "Switch this key off"}
                  >
                  <Toggle
                    size="sm"
                    checked={key.isActive !== false}
                    disabled={isOwnKey(key)}
                    onChange={(nextActive) => handleToggleKeyActive(key, nextActive)}
                  />
                  </div>
                <button
                  onClick={() => {
                    setEditingKey(key);
                      setEditName(key.name || "");
                      setEditGroup(key.group || "");
                      const lim = limitCapOf(key) ? String(limitCapOf(key)) : "";
                      setEditLimit(lim);
                      setEditLimitKind(limitKindOf(key));
                      const resVal = key.resetInterval || "never";
                      if (["never", "5h", "7d", "14d", "30d"].includes(resVal)) {
                        setEditReset(resVal);
                        setEditCustomReset("");
                      } else {
                        setEditReset("custom");
                        setEditCustomReset(resVal);
                      }
                      setEditAllowedModels(key.allowedModels || "*");
                      setEditRpm(key.rpmLimit ? String(key.rpmLimit) : "");
                      setEditTpm(key.tpmLimit ? String(key.tpmLimit) : "");
                      setEditExpiresAt(key.expiresAt || "");
                      setEditPermissions(key.permissions || EMPTY_PERMISSIONS);
                    }}
                    disabled={isOwnKey(key)}
                    className={cn("p-2 hover:bg-black/5 dark:hover:bg-white/5 rounded text-text-muted hover:text-primary transition-all", isOwnKey(key) && "opacity-40 cursor-not-allowed")}
                    title="Edit key settings & quota"
                  >
                    <span className="material-symbols-outlined text-[18px]">edit_note</span>
                  </button>
 <button
 onClick={() => handleDuplicateKey(key)}
 className={cn("p-2 hover:bg-black/5 dark:hover:bg-white/5 rounded text-text-muted hover:text-primary transition-all", isOwnKey(key) && "opacity-40 cursor-not-allowed")}
 title="Duplicate key (copy settings)"
 >
 <span className="material-symbols-outlined text-[18px]">file_copy</span>
 </button>
                  <button
                    onClick={() => handleManualResetUsage(key)}
                    disabled={isOwnKey(key)}
                    className={cn("p-2 hover:bg-black/5 dark:hover:bg-white/5 rounded text-text-muted hover:text-primary transition-all", isOwnKey(key) && "opacity-40 cursor-not-allowed")}
                    title="Reset used tokens to 0"
                  >
                    <span className="material-symbols-outlined text-[18px]">settings_backup_restore</span>
                  </button>
          <button
            onClick={() => { setShowSnippetModal(key); setSnippetLang("curl"); }}
            className="p-2 hover:bg-black/5 dark:hover:bg-white/5 rounded text-text-muted hover:text-primary transition-all"
            title="Code snippet"
          >
            <span className="material-symbols-outlined text-[18px]">code_blocks</span>
          </button>
                  <div className="relative">
                    <button
                      onClick={() => setGroupKey(key)}
                      className="p-2 hover:bg-black/5 dark:hover:bg-white/5 rounded text-text-muted hover:text-primary transition-all"
                      title="Move to group"
                    >
                      <span className="material-symbols-outlined text-[18px]">drive_file_move</span>
                    </button>
                    {groupMenuFor === key.id && (
                      <div className="absolute right-0 top-9 z-30 w-44 rounded-xl bg-surface-2 p-1.5 shadow-lg">
                        {keyGroupOptions.length === 0 && (
                          <p className="px-2 py-1 text-[11px] text-text-muted">No groups yet</p>
                        )}
                        {keyGroupOptions.map((g) => (
                          <button
                            key={g}
                            type="button"
                            onClick={() => moveKeyToGroup(key, g)}
                            className={`block w-full rounded-lg px-2 py-1.5 text-left text-xs transition-colors hover:bg-white/10 ${(key.group || "") === g ? "text-primary" : "text-text-main"}`}
                          >
                            {g}
                          </button>
                        ))}
                        <button
                          type="button"
                          onClick={async () => {
                            const name = ((await uiPrompt("New group name")) || "").trim();
                            if (!name) return;
                            persistGroups((cur) => [...new Set([...cur, name])].sort());
                            moveKeyToGroup(key, name);
                          }}
                          className="mt-1 block w-full rounded-lg border-t border-border/40 px-2 py-1.5 text-left text-xs text-text-muted hover:text-text-main"
                        >
                          + New group…
                        </button>
                        {key.group && (
                          <button
                            type="button"
                            onClick={() => moveKeyToGroup(key, "")}
                            className="block w-full rounded-lg px-2 py-1.5 text-left text-xs text-text-muted hover:text-red-400"
                          >
                            Remove from group
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                  <button
                    onClick={() => handleDeleteKey(key.id)}
                    disabled={isOwnKey(key)}
                    className={cn("p-2 hover:bg-red-500/10 rounded text-red-500 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 transition-all", isOwnKey(key) && "opacity-30 cursor-not-allowed")}
                  >
                    <span className="material-symbols-outlined text-[18px]">delete_sweep</span>
                  </button>
                </div>

                {/* Mobile action bar */}
                <div className="flex sm:hidden items-center justify-end gap-1.5 pt-2 border-t border-border/20 text-text-muted">
                  <button
                    onClick={() => {
                      setEditingKey(key);
                      setEditName(key.name || "");
                      setEditGroup(key.group || "");
                      const lim = limitCapOf(key) ? String(limitCapOf(key)) : "";
                      setEditLimit(lim);
                      setEditLimitKind(limitKindOf(key));
                      const resVal = key.resetInterval || "never";
                      if (["never", "5h", "7d", "14d", "30d"].includes(resVal)) {
                        setEditReset(resVal);
                        setEditCustomReset("");
                      } else {
                        setEditReset("custom");
                        setEditCustomReset(resVal);
                      }
                      setEditAllowedModels(key.allowedModels || "*");
                      setEditRpm(key.rpmLimit ? String(key.rpmLimit) : "");
                      setEditTpm(key.tpmLimit ? String(key.tpmLimit) : "");
                      setEditExpiresAt(key.expiresAt || "");
                      setEditPermissions(key.permissions || EMPTY_PERMISSIONS);
                    }}
                    disabled={isOwnKey(key)}
                    className={cn("p-1.5 hover:bg-surface-2 rounded text-text-muted hover:text-primary transition-all", isOwnKey(key) && "opacity-40 cursor-not-allowed")}
                    title="Edit key"
                  >
                    <span className="material-symbols-outlined text-[16px]">edit_note</span>
                  </button>
                  <button
                    onClick={() => handleDuplicateKey(key)}
                    disabled={isOwnKey(key)}
                    className={cn("p-1.5 hover:bg-surface-2 rounded text-text-muted hover:text-primary transition-all", isOwnKey(key) && "opacity-40 cursor-not-allowed")}
                    title="Duplicate key"
                  >
                    <span className="material-symbols-outlined text-[16px]">file_copy</span>
                  </button>
                  <button
                    onClick={() => handleManualResetUsage(key)}
                    disabled={isOwnKey(key)}
                    className={cn("p-1.5 hover:bg-surface-2 rounded text-text-muted hover:text-primary transition-all", isOwnKey(key) && "opacity-40 cursor-not-allowed")}
                    title="Reset used tokens"
                  >
                    <span className="material-symbols-outlined text-[16px]">settings_backup_restore</span>
                  </button>
                  <button
                    onClick={() => { setShowSnippetModal(key); setSnippetLang("curl"); }}
                    className="p-1.5 hover:bg-surface-2 rounded text-text-muted hover:text-primary transition-all"
                    title="Code snippet"
                  >
                    <span className="material-symbols-outlined text-[16px]">code_blocks</span>
                  </button>                  <div className="relative">
                    <button
                      onClick={() => setGroupKey(key)}
                      className="p-1.5 hover:bg-surface-2 rounded text-text-muted hover:text-primary transition-all"
                      title="Move to group"
                    >
                      <span className="material-symbols-outlined text-[16px]">drive_file_move</span>
                    </button>
                    {groupMenuFor === key.id && (
                      <div className="absolute right-0 top-8 z-30 w-44 rounded-xl bg-surface-2 p-1.5 shadow-lg">
                        {keyGroupOptions.length === 0 && (
                          <p className="px-2 py-1 text-[11px] text-text-muted">No groups yet</p>
                        )}
                        {keyGroupOptions.map((g) => (
                          <button
                            key={g}
                            type="button"
                            onClick={() => moveKeyToGroup(key, g)}
                            className={`block w-full rounded-lg px-2 py-1.5 text-left text-xs transition-colors hover:bg-white/10 ${(key.group || "") === g ? "text-primary" : "text-text-main"}`}
                          >
                            {g}
                          </button>
                        ))}
                        <button
                          type="button"
                          onClick={async () => {
                            const name = ((await uiPrompt("New group name")) || "").trim();
                            if (!name) return;
                            persistGroups((cur) => [...new Set([...cur, name])].sort());
                            moveKeyToGroup(key, name);
                          }}
                          className="mt-1 block w-full rounded-lg border-t border-border/40 px-2 py-1.5 text-left text-xs text-text-muted hover:text-text-main"
                        >
                          + New group…
                        </button>
                        {key.group && (
                          <button
                            type="button"
                            onClick={() => moveKeyToGroup(key, "")}
                            className="block w-full rounded-lg px-2 py-1.5 text-left text-xs text-text-muted hover:text-red-400"
                          >
                            Remove from group
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  <button
                    onClick={() => handleDeleteKey(key.id)}
                    disabled={isOwnKey(key)}
                    className={cn("p-1.5 hover:bg-red-500/10 rounded text-red-500 transition-all", isOwnKey(key) && "opacity-30 cursor-not-allowed")}
                    title="Delete key"
                  >
                    <span className="material-symbols-outlined text-[16px]">delete_sweep</span>
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      {/* Add Key Modal */}
      <Modal
        isOpen={showAddModal}
        title="Issue access key"
        size="lg"
        onClose={closeAddModal}
        footer={
          <>
            <Button onClick={closeAddModal} variant="ghost">
              Cancel
            </Button>
            <Button onClick={handleCreateKey} disabled={!newKeyName.trim()} icon="vpn_key">
              Issue Key
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-5">
          <FormSection
            icon="assignment_ind"
            title="Identity"
            description="What you will see in the key list, and how long the key may live."
          >
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Input
                label="Key Name"
                value={newKeyName}
                onChange={(e) => setNewKeyName(e.target.value)}
                placeholder="Production Key"
              />
              <Input
                label="Key Prefix"
                value={apiKeyPrefix}
                onChange={(e) => setApiKeyPrefix(e.target.value.replace(/[^a-zA-Z0-9]/g, ""))}
                placeholder="sk-"
                spellCheck={false}
                className="font-mono"
                hint={`Minted key: ${apiKeyPrefix ? `${apiKeyPrefix}-` : "sk-"}••••••••`}
              />
            </div>
            <Input
              label="Group (optional)"
              value={newKeyGroup}
              onChange={(e) => setNewKeyGroup(e.target.value)}
              placeholder="e.g. Group 1"
              list="api-key-groups"
              hint="Keys in one group can be filtered together"
            />
            <datalist id="api-key-groups">
              {[...new Set(keys.map((k) => (k.group || "").trim()).filter(Boolean))].map((g) => (
                <option key={g} value={g} />
              ))}
            </datalist>
            <Input
              label="Expiry Date (optional)"
              type="datetime-local"
              value={newKeyExpiresAt}
              onChange={(e) => setNewKeyExpiresAt(e.target.value)}
              hint="Key stops working after this date; leave empty for no expiry"
            />
          </FormSection>

          <FormSection
            icon="tune"
            title="Usage Limit"
            description="One budget is enforced per key. Pick the unit it is measured in."
          >
            <LimitKindPicker value={newKeyLimitKind} onChange={setNewKeyLimitKind} />
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Input
                label={limitFieldLabel(newKeyLimitKind)}
                type="number"
                step={newKeyLimitKind === "cost" ? "0.01" : "1"}
                min="0"
                value={newKeyLimit}
                onChange={(e) => setNewKeyLimit(e.target.value)}
                placeholder={limitPlaceholder(newKeyLimitKind)}
                hint={limitHint(newKeyLimitKind, creatorTokenLimit)}
              />
            </div>
            {newKeyLimitKind !== "cost" && Number(newKeyLimit) > 0 && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Select
                  label="Auto Reset Interval"
                  options={RESET_INTERVAL_OPTIONS}
                  value={newKeyReset}
                  onChange={(e) => setNewKeyReset(e.target.value)}
                />
                {newKeyReset === "custom" && (
                  <Input
                    label="Custom Interval"
                    value={newKeyCustomReset}
                    onChange={(e) => setNewKeyCustomReset(e.target.value)}
                    placeholder="10h"
                    hint="e.g. 10h, 3d"
                  />
                )}
              </div>
            )}
          </FormSection>

          <FormSection
            icon="electric_bolt"
            title="Rate Limits"
            description="Per-minute ceilings, enforced on their own."
          >
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Input
                label="RPM Limit"
                type="number"
                value={newKeyRpm}
                onChange={(e) => setNewKeyRpm(e.target.value)}
                placeholder="0"
                hint="Max requests per minute; 0 = unlimited"
              />
              <Input
                label="TPM Limit"
                type="number"
                value={newKeyTpm}
                onChange={(e) => setNewKeyTpm(e.target.value)}
                placeholder="0"
                hint="Max tokens per minute; 0 = unlimited"
              />
            </div>
          </FormSection>

          <FormSection
            icon="manage_accounts"
            title="Access"
            description="Which models the key may call, and what it may do in the dashboard."
          >
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between">
                <label className="text-sm font-medium text-text-main">
                  Allowed Models
                </label>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon="add_circle"
                    onClick={() => {
                      setPickerTarget("create");
                      setShowModelPicker(true);
                  }}
                >
                  Select Models
                </Button>
              </div>
              <Input
                value={newKeyAllowedModels}
                readOnly
                inputClassName="truncate font-mono"
                hint={isApiKeyUser && creatorAllowedModels !== "*" ? `Limited to your allowed models: ${creatorAllowedModels}` : "Pick models with Select Models. * allows all models."}
              />
              {parseAllowedModelsList(newKeyAllowedModels).length > 0 && (
                <div className="flex flex-wrap gap-1.5 mt-1">
                  {parseAllowedModelsList(newKeyAllowedModels).map((m) => (
                    <span
                      key={m}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-primary/10 text-primary font-mono text-xs"
                    >
                      {m}
                      <button
                        type="button"
                        onClick={() => removeAllowedModel("create", m)}
                        className="hover:text-red-500 transition-colors"
                      >
                        <span className="material-symbols-outlined text-[14px]">cancel</span>
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>
            <PermissionsEditor
              value={newKeyPermissions}
              onChange={setNewKeyPermissions}
              allowed={creatorPermissions}
              locked={permissionsLocked}
              lockedReason={PERMISSIONS_LOCKED_REASON}
            />
          </FormSection>
        </div>
      </Modal>

      {/* Edit Key Modal */}
      <Modal
        isOpen={!!editingKey}
        title={`Edit API Key: ${editingKey?.name || ""}`}
        size="lg"
        onClose={() => setEditingKey(null)}
        footer={
          <>
            <Button onClick={() => setEditingKey(null)} variant="ghost">
              Cancel
            </Button>
            <Button onClick={handleSaveEditedKey} icon="save_as">
              Save Changes
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-5">
          <FormSection
            icon="assignment_ind"
            title="Identity"
            description="What you will see in the key list, and how long the key may live."
          >
            <Input
              label="Key Name"
              value={editName}
              onChange={(e) => setEditName(e.target.value)}
              placeholder="Production Key"
            />
            <Input
              label="Group (optional)"
              value={editGroup}
              onChange={(e) => setEditGroup(e.target.value)}
              placeholder="e.g. Group 1"
              list="api-key-groups"
            />
            <Input
              label="Expiry Date (optional)"
              type="datetime-local"
              value={editExpiresAt}
              onChange={(e) => setEditExpiresAt(e.target.value)}
              hint="Key stops working after this date; leave empty for no expiry"
            />
          </FormSection>

          <FormSection
            icon="tune"
            title="Usage Limit"
            description="One budget is enforced per key. Pick the unit it is measured in."
          >
            <LimitKindPicker value={editLimitKind} onChange={setEditLimitKind} />
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Input
                label={limitFieldLabel(editLimitKind)}
                type="number"
                step={editLimitKind === "cost" ? "0.01" : "1"}
                min="0"
                value={editLimit}
                onChange={(e) => setEditLimit(e.target.value)}
                placeholder={limitPlaceholder(editLimitKind)}
                hint={limitHint(editLimitKind, creatorTokenLimit)}
              />
            </div>
            {editLimitKind !== "cost" && Number(editLimit) > 0 && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Select
                  label="Auto Reset Interval"
                  options={RESET_INTERVAL_OPTIONS}
                  value={editReset}
                  onChange={(e) => setEditReset(e.target.value)}
                />
                {editReset === "custom" && (
                  <Input
                    label="Custom Interval"
                    value={editCustomReset}
                    onChange={(e) => setEditCustomReset(e.target.value)}
                    placeholder="10h"
                    hint="e.g. 10h, 3d"
                  />
                )}
              </div>
            )}
          </FormSection>

          <FormSection
            icon="electric_bolt"
            title="Rate Limits"
            description="Per-minute ceilings, enforced on their own."
          >
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Input
                label="RPM Limit"
                type="number"
                value={editRpm}
                onChange={(e) => setEditRpm(e.target.value)}
                placeholder="0"
                hint="Max requests per minute; 0 = unlimited"
              />
              <Input
                label="TPM Limit"
                type="number"
                value={editTpm}
                onChange={(e) => setEditTpm(e.target.value)}
                placeholder="0"
                hint="Max tokens per minute; 0 = unlimited"
              />
            </div>
          </FormSection>

          <FormSection
            icon="manage_accounts"
            title="Access"
            description="Which models the key may call, and what it may do in the dashboard."
          >
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between">
                <label className="text-sm font-medium text-text-main">
                  Allowed Models
                </label>
                <Button
                  size="sm"
                  variant="ghost"
                  icon="add_circle"
                  onClick={() => {
                    setPickerTarget("edit");
                    setShowModelPicker(true);
                  }}
                >
                  Select Models
                </Button>
              </div>
              <Input
                value={editAllowedModels}
                readOnly
                inputClassName="truncate font-mono"
                hint="Pick models with Select Models. * allows all models."
              />
              {parseAllowedModelsList(editAllowedModels).length > 0 && (
                <div className="flex flex-wrap gap-1.5 mt-1">
                  {parseAllowedModelsList(editAllowedModels).map((m) => (
                    <span
                      key={m}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-primary/10 text-primary font-mono text-xs"
                    >
                      {m}
                      <button
                        type="button"
                        onClick={() => removeAllowedModel("edit", m)}
                        className="hover:text-red-500 transition-colors"
                      >
                        <span className="material-symbols-outlined text-[14px]">cancel</span>
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>
            <PermissionsEditor
              value={editPermissions}
              onChange={setEditPermissions}
              allowed={creatorPermissions}
              locked={permissionsLocked}
              lockedReason={PERMISSIONS_LOCKED_REASON}
            />
          </FormSection>
        </div>
      </Modal>

      {/* Created Key Modal */}
      <Modal
        isOpen={!!createdKey}
        title="API Key Created"
        onClose={() => setCreatedKey(null)}
      >
        <div className="flex flex-col gap-4">
          <div className="bg-yellow-50 dark:bg-yellow-900/20 border border-yellow-200 dark:border-yellow-800 rounded-lg p-4">
            <p className="text-sm text-yellow-800 dark:text-yellow-200 mb-2 font-medium">
              Save this key now!
            </p>
            <p className="text-sm text-yellow-700 dark:text-yellow-300">
              Store this key now, because it is shown only once.
            </p>
          </div>
          <div className="flex gap-2">
            <Input
              value={createdKey || ""}
              readOnly
              className="flex-1 min-w-0 font-mono text-sm" inputClassName="truncate"
            />
            <Button
              variant="secondary"
              icon={copied === "created_key" ? "task_alt" : "file_copy"}
              className="flex-shrink-0"
              onClick={() => copy(createdKey, "created_key")}
            >
              {copied === "created_key" ? "Copied!" : "Copy"}
            </Button>
          </div>
          <Button onClick={() => setCreatedKey(null)} fullWidth>
            Done
          </Button>
        </div>
      </Modal>

      {/* Model Select Modal for API Keys */}
      <GroupPickerModal
          isOpen={!!groupKey}
          title={groupKey ? `Move "${groupKey.name}" to a group` : "Move to group"}
          options={keyGroupOptions}
          current={groupKey?.group || ""}
          onClose={() => setGroupKey(null)}
          onSelect={(g) => { const k = groupKey; setGroupKey(null); if (k) moveKeyToGroup(k, g); }}
          onRemove={groupKey?.group ? () => { const k = groupKey; setGroupKey(null); if (k) moveKeyToGroup(k, ""); } : undefined}
          onNew={async () => {
            const k = groupKey;
            const name = ((await uiPrompt("New group name")) || "").trim();
            if (!name) return;
            persistGroups((cur) => [...new Set([...cur, name])].sort());
            setGroupKey(null);
            if (k) moveKeyToGroup(k, name);
          }}
        />

      {showModelPicker && (
        <ModelSelectModal
          allowProviderWildcard
          isOpen={showModelPicker}
          onClose={() => setShowModelPicker(false)}
          onSelect={handleSelectModelForPicker}
          onDeselect={handleDeselectModelForPicker}
          activeProviders={activeProviders}
          modelAliases={modelAliases}
          title="Select Allowed Models"
          size="full"
          addedModelValues={parseAllowedModelsList(pickerTarget === "create" ? newKeyAllowedModels : editAllowedModels)}
          allowedModelPatterns={scopedModelPatterns}
          closeOnSelect={false}
        />
      )}

      {/* Enable Tunnel Modal */}
      <Modal
        isOpen={showEnableTunnelModal}
        title="Enable Tunnel"
        onClose={() => setShowEnableTunnelModal(false)}
      >
        <div className="flex flex-col gap-4">
          <div className="bg-surface-2 border border-border-subtle rounded-lg p-4">
            <div className="flex items-start gap-3">
              <span className="material-symbols-outlined text-primary">cloud_circle</span>
              <div>
                <p className="text-sm text-text-main font-medium mb-1">
                  Cloudflare Tunnel
                </p>
                <p className="text-sm text-text-muted">
                  Expose your local 9Router to the internet without port forwarding or a static IP, then use the URL in Cursor, Cline, and other tools from anywhere.
                </p>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            {TUNNEL_BENEFITS.map((benefit) => (
              <div key={benefit.title} className="flex flex-col items-center text-center p-3 rounded-lg bg-sidebar/50">
                <span className="material-symbols-outlined text-xl text-primary mb-1">{benefit.icon}</span>
                <p className="text-xs font-semibold">{benefit.title}</p>
                <p className="text-xs text-text-muted">{benefit.desc}</p>
              </div>
            ))}
          </div>

          <p className="text-xs text-text-muted">
            Needs outbound port 7844 (TCP/UDP) and may take 10-30s to connect.
          </p>

          <div className="flex gap-2">
            <Button onClick={handleEnableTunnel} fullWidth>
              Start Tunnel
            </Button>
            <Button onClick={() => setShowEnableTunnelModal(false)} variant="ghost" fullWidth>Cancel</Button>
          </div>
        </div>
      </Modal>

      {/* Disable Cloudflare Tunnel Modal */}
      <Modal
        isOpen={showDisableTunnelModal}
        title="Disable Tunnel"
        onClose={() => !tunnelLoading && setShowDisableTunnelModal(false)}
      >
        <div className="flex flex-col gap-4">
          <p className="text-sm text-text-muted">The Cloudflare tunnel will disconnect and its URL will stop working.</p>
          <div className="flex gap-2">
            <Button onClick={handleDisableTunnel} fullWidth disabled={tunnelLoading} variant="danger">
              {tunnelLoading ? "Disabling..." : "Disable"}
            </Button>
            <Button onClick={() => setShowDisableTunnelModal(false)} variant="ghost" fullWidth disabled={tunnelLoading}>Cancel</Button>
          </div>
        </div>
      </Modal>

      {/* Tailscale Modal */}
      <Modal
        isOpen={showTsModal}
        title="Tailscale Funnel"
        onClose={() => { if (!tsInstalling) { setShowTsModal(false); setTsSudoPassword(""); setTsStatus(null); } }}
      >
        <div className="flex flex-col gap-4">
          {/* Checking state */}
          {tsInstalled === null && (
            <p className="text-sm text-text-muted flex items-center gap-2">
              <span className="material-symbols-outlined animate-spin text-sm">sync</span>
              Checking...
            </p>
          )}

          {/* Not installed */}
          {tsInstalled === false && !tsInstalling && (
            <div className="flex flex-col gap-3">
              <p className="text-sm text-text-muted">Install Tailscale to enable Funnel.</p>
              <div className="flex gap-2">
                <Button onClick={handleInstallTailscale} fullWidth>
                  Install Tailscale
                </Button>
                <Button onClick={() => setShowTsModal(false)} variant="ghost" fullWidth>Cancel</Button>
              </div>
            </div>
          )}

          {/* Installing with progress log */}
          {tsInstalling && (
            <div className="flex flex-col gap-2">
              <div className="flex items-center gap-2 text-sm text-text-muted">
                <span className="material-symbols-outlined animate-spin text-sm">sync</span>
                Installing Tailscale...
              </div>
              {tsInstallLog.length > 0 && (
                <div ref={tsLogRef} className="bg-black/5 dark:bg-white/5 rounded p-2 max-h-40 overflow-y-auto font-mono text-xs text-text-muted">
                  {tsInstallLog.map((line, i) => (
                    <div key={i}>{line}</div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Installed: show Connect button */}
          {tsInstalled === true && !tsInstalling && (
            <div className="flex flex-col gap-3">
              <div className="flex items-center gap-2 text-sm text-green-600 dark:text-green-400">
                <span className="material-symbols-outlined text-[16px]">task_alt</span>
                Tailscale installed
              </div>
              <div className="flex gap-2">
                <Button
                  onClick={() => handleConnectTailscale()}
                  fullWidth
                >
                  Connect
                </Button>
                <Button onClick={() => setShowTsModal(false)} variant="ghost" fullWidth>Cancel</Button>
              </div>
            </div>
          )}

          {tsStatus && <StatusAlert status={tsStatus} />}
        </div>
      </Modal>

      {/* Disable Tailscale Modal */}
      <Modal
        isOpen={showDisableTsModal}
        title="Disable Tailscale"
        onClose={() => !tsLoading && setShowDisableTsModal(false)}
      >
        <div className="flex flex-col gap-4">
          <p className="text-sm text-text-muted">Tailscale Funnel will stop and its URL will become unreachable.</p>
          <div className="flex gap-2">
            <Button onClick={handleDisableTailscale} fullWidth disabled={tsLoading} variant="danger">
              {tsLoading ? "Disabling..." : "Disable"}
            </Button>
            <Button onClick={() => setShowDisableTsModal(false)} variant="ghost" fullWidth disabled={tsLoading}>Cancel</Button>
          </div>
        </div>
      </Modal>

      {/* Snippet Modal */}
<Modal
  isOpen={!!showSnippetModal}
  title="Code Snippet"
  onClose={() => setShowSnippetModal(null)}
>
  <div className="flex flex-col gap-4">
 <SegmentedControl
 options={[
 { value: "curl", label: "cURL" },
 { value: "python", label: "Python" },
 { value: "node", label: "Node.js" },
 { value: "go", label: "Go" },
 ]}
 value={snippetLang}
 onChange={setSnippetLang}
 size="sm"
 className="w-full sm:w-auto"
 />
    <pre className="bg-surface-2 border border-border/50 rounded-[10px] p-4 text-xs text-text-main font-mono overflow-x-auto max-h-64 whitespace-pre-wrap break-all">
      {showSnippetModal && generateSnippet(snippetLang, showSnippetModal.key, typeof window !== "undefined" ? window.location.origin : "")}
    </pre>
    <Button
      onClick={() => {
        if (showSnippetModal) {
          const text = generateSnippet(snippetLang, showSnippetModal.key, typeof window !== "undefined" ? window.location.origin : "");
          navigator.clipboard.writeText(text);
        }
      }}
      icon="file_copy"
      fullWidth
    >
      Copy to Clipboard
    </Button>
  </div>
</Modal>


{/* Confirm Modal */}
      <ConfirmModal
        isOpen={!!confirmState}
        onClose={() => setConfirmState(null)}
        onConfirm={confirmState?.onConfirm}
        title={confirmState?.title || "Confirm"}
        message={confirmState?.message}
        variant="danger"
      />

      {showBulkEdit && (
        <BulkEditKeys
          selectedCount={selectedKeyIds.size}
          onApply={handleBulkEditApply}
          onClose={() => setShowBulkEdit(false)}
        />
      )}
    </div>
  );
}


APIPageClient.propTypes = {
  machineId: PropTypes.string.isRequired,
};
