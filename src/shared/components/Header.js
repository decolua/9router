"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import Link from "next/link";
import Image from "next/image";
import PropTypes from "prop-types";
import { cn } from "@/shared/utils/cn";
import { APP_CONFIG } from "@/shared/constants/config";
import HeaderMenu from "@/shared/components/HeaderMenu";
import NotificationBell from "@/shared/components/NotificationBell";
import { useHeaderSearchStore } from "@/store/headerSearchStore";
import useSettingsStore from "@/store/settingsStore";
import { useSessionStore } from "@/store/sessionStore";
import { OAUTH_PROVIDERS, DEVICE_PROVIDERS, APIKEY_PROVIDERS } from "@/shared/constants/config";
import { MEDIA_PROVIDER_KINDS, AI_PROVIDERS } from "@/shared/constants/providers";
import { getProviderIconSrc } from "@/shared/utils/providerIcon";
import { translate } from "@/i18n/runtime";

// Legacy short routes (/media-providers/web) share the canonical kind ids so the
// page banner never falls back to a raw slug for a title.
const KIND_ALIAS = { web: "webSearch", search: "webSearch", fetch: "webFetch" };

export const getPageInfo = (pathname) => {
  if (!pathname) return { title: "", description: "", breadcrumbs: [] };

  // Media provider detail: /dashboard/media-providers/[kind]/[id]
  const mediaDetailMatch = pathname.match(/\/media-providers\/([^/]+)\/([^/]+)$/);
  if (mediaDetailMatch) {
    const kindId = KIND_ALIAS[mediaDetailMatch[1]] || mediaDetailMatch[1];
    const providerId = mediaDetailMatch[2];
    const kindConfig = MEDIA_PROVIDER_KINDS.find((k) => k.id === kindId);
    const provider = AI_PROVIDERS[providerId];
    return {
      title: provider?.name || providerId,
      description: "",
      breadcrumbs: [
        { label: "Media Providers", href: `/dashboard/media-providers/${kindId}` },
        { label: kindConfig?.label || kindId, href: `/dashboard/media-providers/${kindId}` },
        { label: provider?.name || providerId, image: getProviderIconSrc(providerId) },
      ],
    };
  }

  // Media provider kind: /dashboard/media-providers/[kind]
  const mediaKindMatch = pathname.match(/\/media-providers\/([^/]+)$/);
  if (mediaKindMatch) {
    const kindId = KIND_ALIAS[mediaKindMatch[1]] || mediaKindMatch[1];
    const kindConfig = MEDIA_PROVIDER_KINDS.find((k) => k.id === kindId);
    return {
      title: kindConfig?.label || kindId,
      description: `Manage your ${kindConfig?.label || kindId} providers`,
      icon: kindConfig?.icon || "video_library",
      breadcrumbs: [],
    };
  }

  // Provider detail page: /dashboard/providers/[id]
  const providerMatch = pathname.match(/\/providers\/([^/]+)$/);
  if (providerMatch) {
    const providerId = providerMatch[1];
    const providerInfo =
      OAUTH_PROVIDERS[providerId] || DEVICE_PROVIDERS[providerId] || APIKEY_PROVIDERS[providerId];
    if (providerInfo) {
      return {
        title: providerInfo.name,
        description: "",
        breadcrumbs: [
          { label: "Providers", href: "/dashboard/providers" },
          {
            label: providerInfo.name,
            image: getProviderIconSrc(providerInfo.id),
          },
        ],
      };
    }
  }

  if (pathname.includes("/media-providers"))
    return {
      title: "Media Providers",
      description: "Image, video and audio providers wired into the same router",
      icon: "perm_media",
      breadcrumbs: [{ label: "Dashboard", href: "/dashboard" }, { label: "Media Providers" }],
    };

  if (pathname === "/dashboard/settings" || pathname.startsWith("/dashboard/settings/"))
    return {
      title: "Settings",
      description: "Appearance, pricing and instance behaviour",
      icon: "settings",
      breadcrumbs: [{ label: "Dashboard", href: "/dashboard" }, { label: "Settings" }],
    };

  if (pathname.includes("/providers") && !pathname.includes("/media-providers"))
    return {
      title: "Providers",
      description: "Manage your AI provider connections",
      icon: "hub",
      breadcrumbs: [],
    };
  if (pathname.includes("/combos"))
    return {
      title: "Combos",
      description: "Model combos with fallback",
      icon: "merge_type",
      breadcrumbs: [],
    };
  if (pathname.includes("/usage"))
    return {
      title: "Usage & Analytics",
      description:
        "Monitor your API usage, token consumption, and request logs",
      icon: "query_stats",
      breadcrumbs: [],
    };
  if (pathname.includes("/auth-files"))
    return {
      title: "Auth Files",
      description: "Map provider credentials stored in the local database",
      icon: "key_vertical",
      breadcrumbs: [],
    };
  if (pathname.includes("/quota"))
    return {
      title: "Quota Tracker",
      description: "Track and manage your API quota limits",
      icon: "speed",
      breadcrumbs: [],
    };
  if (pathname.includes("/mitm"))
    return {
      title: "MITM Proxy",
      description: "Intercept CLI tool traffic and route through 9Router",
      icon: "shield_lock",
      breadcrumbs: [],
    };
  if (pathname.includes("/token-saver"))
    return {
      title: "Token Saver",
      description: "Compress prompts and outputs to save tokens",
      icon: "compress",
      breadcrumbs: [],
    };
  if (pathname.includes("/cli-tools"))
    return {
      title: "CLI Tools",
      description: "Configure CLI tools",
      icon: "code_blocks",
      breadcrumbs: [],
    };
  if (pathname.includes("/proxy-pools"))
    return {
      title: "Proxy Pools",
      description: "Manage your proxy pool configurations",
      icon: "router",
      breadcrumbs: [],
    };
  if (pathname.includes("/skills"))
    return {
      title: "Skill Studio",
      description: "Named instruction packs, imported from files or GitHub and bound to your models",
      icon: "psychology_alt",
      breadcrumbs: [],
    };
  if (pathname.includes("/endpoint"))
    return {
      title: "Endpoint",
      description: "API endpoint configuration",
      icon: "network_node",
      breadcrumbs: [],
    };
  if (pathname.includes("/profile"))
    return {
      title: "Settings",
      description: "9Router configuration and preferences",
      icon: "manage_accounts",
      breadcrumbs: [],
    };
  if (pathname.includes("/experiments"))
    return {
      title: "Experiment Features",
      description: "Experimental and advanced security toggles",
      icon: "biotech",
      breadcrumbs: [],
    };
  if (pathname.includes("/translator"))
    return {
      title: "Translator",
      description: "Debug translation flow between formats",
      icon: "swap_horiz",
      breadcrumbs: [],
    };

  if (pathname.includes("/model-editor"))
    return {
      title: "Model Studio",
      description: "Register custom model routes and edit their payloads",
      icon: "edit_note",
      breadcrumbs: [],
    };
  if (pathname.includes("/arena"))
    return {
      title: "Compare Models",
      description: "Run one prompt across models and diff the answers",
      icon: "compare_arrows",
      breadcrumbs: [],
    };
  if (pathname.includes("/auto-harvester"))
    return {
      title: "Proxy Harvester",
      description: "Collect and validate free proxy candidates",
      icon: "dynamic_feed",
      breadcrumbs: [],
    };
  if (pathname.includes("/api-key-usage"))
    return {
      title: "API Key Usage",
      description: "Per-key request and token consumption",
      icon: "vpn_key",
      breadcrumbs: [],
    };
  if (pathname.includes("/pxpipe"))
    return {
      title: "PX Pipe",
      description: "Prompt transformation pipeline",
      icon: "swap_calls",
      breadcrumbs: [],
    };
  if (pathname.includes("/basic-chat"))
    return {
      title: "Basic Chat",
      description: "Quick chat against any configured route",
      icon: "forum",
      breadcrumbs: [],
    };
  if (pathname.includes("/plugins"))
    return {
      title: "Plugins",
      description: "Installed plugins and their runtime state",
      icon: "extension",
      breadcrumbs: [],
    };
  if (pathname.includes("/changelog"))
    return {
      title: "Changelog",
      description: "Every release, complete and in order",
      icon: "history_edu",
      breadcrumbs: [],
    };
  if (pathname.includes("/request-debug"))
    return {
      title: "Request Debug",
      description: "Full request capture, system prompt, messages, headers and response",
      icon: "bug_report",
      breadcrumbs: [],
    };
  if (pathname.includes("/logs") || pathname.includes("/console-log") || pathname.includes("/error-log"))
    return {
      title: "Error & Console Logs",
      description: "Live system console stream and captured error records",
      icon: "summarize",
      breadcrumbs: [],
    };
  if (pathname === "/dashboard")
    return {
      title: "Endpoint",
      description: "API endpoint configuration",
      icon: "network_node",
      breadcrumbs: [],
    };
  return { title: "", description: "", breadcrumbs: [] };
};

/* ---------------------------------------------------------------------------
   Top chrome — brand, page context, global actions, collapsible menu sheet
   (chevron-down toggle under the title row) and the ⌘K jump palette.
   --------------------------------------------------------------------------- */

const VISIBLE_MEDIA_KINDS = ["embedding", "image", "imageToText", "tts", "stt", "webSearch", "webFetch", "video", "music", "systemone"];
const COMBINED_WEB_ITEM = { href: "/dashboard/media-providers/web", label: "Web Search & Fetch", icon: "explore" };

const NAV_GROUPS = [
  {
    label: "Traffic",
    items: [
      { href: "/dashboard/endpoint", label: "Endpoint & Keys", icon: "network_node" },
      { href: "/dashboard/providers", label: "Provider Connections", icon: "hub" },
      { href: "/dashboard/combos", label: "Model Routes", icon: "merge_type" },
    ],
  },
  {
    label: "Build",
    items: [
      { href: "/dashboard/model-editor", label: "Model Studio", icon: "edit_square" },
      { href: "/dashboard/skills", label: "Skill Studio", icon: "psychology_alt" },
      { href: "/dashboard/arena", label: "Model Lab", icon: "compare" },
      { href: "/dashboard/auto-harvester", label: "Provider Discovery", icon: "network_check" },
      { href: "/dashboard/cli-tools", label: "CLI Integrations", icon: "code_blocks" },
      { href: "/dashboard/token-saver", label: "Request Optimizer", icon: "compress" },
    ],
  },
  {
    label: "Observe",
    items: [
      { href: "/dashboard/usage", label: "Usage & Analytics", icon: "query_stats" },
      { href: "/dashboard/quota", label: "Quota Tracker", icon: "speed" },
      { href: "/dashboard/logs", label: "Activity Logs", icon: "receipt" },
    ],
  },
  {
    label: "Instance",
    items: [
      { href: "/dashboard/request-debug", label: "Request Debug", icon: "bug_report" },
      { href: "/dashboard/translator", label: "Translator", icon: "swap_horiz", flag: "translator" },
      { href: "/dashboard/proxy-pools", label: "Network Pools", icon: "router" },
      { href: "/dashboard/profile", label: "Instance Settings", icon: "manage_accounts" },
      { href: "/dashboard/experiments", label: "Labs & Experiments", icon: "biotech" },
    ],
  },
];

// Which permission an API-key session needs to see a route. Routes missing from
// this map are admin-only surfaces (settings, experiments, ...) and stay hidden
// for key sessions, matching the Sidebar rules this replaces.
const APIKEY_PERMISSION = {
  "/dashboard/endpoint": "manageApiKeys",
  "/dashboard/providers": "manageProviders",
  "/dashboard/combos": "manageModels",
  "/dashboard/usage": "viewUsage",
  "/dashboard/quota": "manageProviders",
  "/dashboard/cli-tools": "manageTools",
  "/dashboard/token-saver": "manageTools",
  "/dashboard/model-editor": "manageModels",
  "/dashboard/arena": "manageModels",
  "/dashboard/auto-harvester": "manageAdvanced",
  "/dashboard/logs": "manageAdvanced",
  "/dashboard/request-debug": "manageAdvanced",
  "/dashboard/translator": "manageAdvanced",
  "/dashboard/proxy-pools": "manageAdvanced",
};

function useSessionGate() {
  const role = useSessionStore((state) => state.role);
  const permissions = useSessionStore((state) => state.permissions);
  const loaded = useSessionStore((state) => state.loaded);
  const setSession = useSessionStore((state) => state.setSession);
  const sessionRole = role || null;
  const sessionPermissions = permissions || null;
  const authStatus = { role: sessionRole, permissions: sessionPermissions };

  useEffect(() => {
    let cancelled = false;
    fetch("/api/auth/status")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!cancelled && data) setSession(data);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [setSession]);

  const isApiKeyUser = authStatus.role === "apikey";
  return { ready: loaded === true, isApiKeyUser, permissions: authStatus.permissions || {} };
}

function isRouteActive(pathname, href) {
  if (!pathname) return false;
  if (href === "/dashboard/endpoint") {
    return pathname === "/dashboard" || pathname.startsWith("/dashboard/endpoint");
  }
  return pathname === href || pathname.startsWith(`${href}/`) || pathname.startsWith(href);
}

export default function Header() {
  const pathname = usePathname();
  const [displayName, setDisplayName] = useState("");
  const [loginMethod, setLoginMethod] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState("");
  const [paletteIndex, setPaletteIndex] = useState(0);
  const [translatorEnabled, setTranslatorEnabled] = useState(false);
  const menuRef = useRef(null);
  const toggleRef = useRef(null);
  const paletteInputRef = useRef(null);
  const { ready, isApiKeyUser, permissions } = useSessionGate();

  const pageInfo = useMemo(() => getPageInfo(pathname), [pathname]);
  const { title, description, icon } = pageInfo;

  useEffect(() => {
    let cancelled = false;
    async function loadAuthStatus() {
      try {
        const res = await fetch("/api/auth/status", { cache: "no-store" });
        if (!res.ok) return;
        const data = await res.json();
        if (!cancelled) {
          setDisplayName(data?.displayName || data?.samlName || data?.samlEmail || data?.oidcName || data?.oidcEmail || "");
          setLoginMethod(data?.loginMethod || "");
        }
      } catch {
        if (!cancelled) {
          setDisplayName("");
          setLoginMethod("");
        }
      }
    }
    loadAuthStatus();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!ready || isApiKeyUser) return;
    useSettingsStore
      .getState()
      .fetchSettings()
      .then((data) => {
        if (data?.enableTranslator) setTranslatorEnabled(true);
      })
      .catch(() => {});
  }, [ready, isApiKeyUser]);

  const canSee = (item) => {
    if (!ready) return false;
    if (item.flag === "translator" && !translatorEnabled) return false;
    if (!isApiKeyUser) return true;
    if (item.href === "/dashboard/profile" || item.href === "/dashboard/experiments") return false;
    const perm = APIKEY_PERMISSION[item.href];
    return Boolean(perm && permissions[perm]);
  };

  // Close the menu sheet on route change.
  useEffect(() => {
    setMenuOpen(false);
  }, [pathname]);

  // Close the menu sheet on outside click / Esc.
  useEffect(() => {
    if (!menuOpen) return undefined;
    const onDown = (e) => {
      const inSheet = menuRef.current && menuRef.current.contains(e.target);
      const inToggle = toggleRef.current && toggleRef.current.contains(e.target);
      if (!inSheet && !inToggle) setMenuOpen(false);
    };
    const onKey = (e) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  const mediaItems = useMemo(() => {
    if (!ready) return [];
    if (isApiKeyUser && !permissions.manageMediaProviders) return [];
    return [
      ...MEDIA_PROVIDER_KINDS.filter((kind) => VISIBLE_MEDIA_KINDS.includes(kind.id)).map((kind) => ({
        href: `/dashboard/media-providers/${kind.id}`,
        icon: kind.icon,
        label: kind.label,
        group: "Media",
      })),
      { ...COMBINED_WEB_ITEM, group: "Media" },
    ];
  }, [ready, isApiKeyUser, permissions]);

  const groups = useMemo(
    () =>
      NAV_GROUPS.map((g) => ({
        label: g.label,
        items: g.items.filter(canSee).map((it) => ({ ...it, group: g.label })),
      })).filter((g) => g.items.length > 0),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ready, isApiKeyUser, permissions, translatorEnabled]
  );

  // ⌘K palette
  const paletteItems = useMemo(() => {
    const all = [...groups.flatMap((g) => g.items), ...mediaItems];
    const q = paletteQuery.trim().toLowerCase();
    if (!q) return all;
    return all.filter((it) => it.label.toLowerCase().includes(q) || it.href.toLowerCase().includes(q) || (it.group || "").toLowerCase().includes(q));
  }, [paletteQuery, groups, mediaItems]);

  useEffect(() => {
    setPaletteIndex(0);
  }, [paletteQuery, paletteOpen]);

  useEffect(() => {
    const onKey = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteQuery("");
        setPaletteOpen((v) => !v);
      } else if (e.key === "Escape") {
        setPaletteOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    if (paletteOpen && paletteInputRef.current) paletteInputRef.current.focus();
  }, [paletteOpen]);

  const handleLogout = async () => {
    try {
      const res = await fetch("/api/auth/logout", { method: "POST" });
      if (res.ok) window.location.assign("/login");
    } catch (err) {
      console.error("Failed to logout:", err);
    }
  };

  const onPaletteKeyDown = (e) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setPaletteIndex((i) => Math.min(i + 1, paletteItems.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setPaletteIndex((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter") {
      const target = paletteItems[paletteIndex];
      if (target) {
        e.preventDefault();
        setPaletteOpen(false);
        window.location.assign(target.href);
      }
    }
  };

  const activePill = (href) => isRouteActive(pathname, href);

  return (
    <>
      {menuOpen && <div className="menusheet-veil" aria-hidden="true" />}

      <header className="neo-topbar topbar">
        <div className="topbar-row">
          <Link href="/dashboard" className="topbar-brand" aria-label={`${APP_CONFIG.name} dashboard`}>
            <span className="topbar-mark">
              <Image src="/providers/v11/9router-logo.png" alt={APP_CONFIG.name} width={30} height={30} className="size-full object-contain" sizes="30px" priority unoptimized />
            </span>
            <span className="topbar-brand-text">
              <strong>{APP_CONFIG.name}</strong>
              <small>v{APP_CONFIG.release}</small>
            </span>
          </Link>

          <span className="topbar-rule" aria-hidden="true" />

          <div className="topbar-context" title={description || title}>
            <span className="material-symbols-outlined">{icon || "dashboard"}</span>
            <div className="topbar-context-text">
              <h1>{title || APP_CONFIG.name}</h1>
              {description ? <p>{description}</p> : null}
            </div>
          </div>

          <div className="topbar-actions">
            {displayName && (loginMethod === "OIDC" || loginMethod === "SAML") && (
              <div className="topbar-who" title={displayName}>
                <span className="material-symbols-outlined">account_circle</span>
                <span className="topbar-who-name">{displayName}</span>
                <span className="topbar-who-tag">{loginMethod}</span>
              </div>
            )}
            <HeaderSearch />
            <button
              type="button"
              className="topbar-jump"
              onClick={() => {
                setPaletteQuery("");
                setPaletteOpen(true);
              }}
              aria-label="Jump to a menu"
            >
              <span className="material-symbols-outlined">search</span>
              <span className="topbar-jump-label">Jump to…</span>
              <kbd>⌘K</kbd>
            </button>
            <a
              href="https://github.com/serenhope/9router"
              target="_blank"
              rel="noopener noreferrer"
              className="topbar-icon-btn hidden md:flex"
              title="Visit on GitHub"
              aria-label="Visit on GitHub"
            >
              <svg className="size-4 fill-current shrink-0" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M12 0C5.37 0 0 5.37 0 12c0 5.31 3.435 9.795 8.205 11.385.6.105.825-.255.825-.57 0-.285-.015-1.23-.015-2.235-3.015.555-3.795-.735-4.035-1.41-.135-.345-.72-1.41-1.23-1.695-.42-.225-1.02-.78-.015-.795.945-.015 1.62.87 1.845 1.23 1.08 1.815 2.805 1.305 3.495.99.105-.78.42-1.305.765-1.605-2.67-.3-5.46-1.335-5.46-5.925 0-1.305.465-2.385 1.23-3.225-.12-.3-.54-1.53.12-3.18 0 0 1.005-.315 3.3 1.23.96-.27 1.98-.405 3-.405s2.04.135 3 .405c2.295-1.56 3.3-1.23 3.3-1.23.66 1.65.24 2.88.12 3.18.765.84 1.23 1.905 1.23 3.225 0 4.605-2.805 5.625-5.475 5.925.435.375.81 1.095.81 2.22 0 1.605-.015 2.895-.015 3.3 0 .315.225.69.825.57A12.02 12.02 0 0024 12c0-6.63-5.37-12-12-12z" />
              </svg>
            </a>
            <NotificationBell />
            <HeaderMenu onLogout={handleLogout} />
          </div>
        </div>

        <div className="topnav">
          <button
            ref={toggleRef}
            type="button"
            className={cn("topnav-toggle", menuOpen && "is-open")}
            onClick={() => setMenuOpen((v) => !v)}
            aria-expanded={menuOpen}
            aria-controls="menu-sheet"
          >
            <span className="material-symbols-outlined topnav-toggle-icon">expand_more</span>
            <span className="topnav-toggle-title">Menu</span>
            <span className="topnav-toggle-current">{title ? `· ${title}` : "All menus"}</span>
          </button>

          {menuOpen && (
            <nav id="menu-sheet" ref={menuRef} className="menusheet" aria-label="All menus">
              <div className="menusheet-head">
                <span className="menusheet-logo">
                  <Image src="/providers/v11/9router-logo.png" alt={APP_CONFIG.name} width={34} height={34} className="size-full object-contain" sizes="34px" unoptimized />
                </span>
                <div className="menusheet-head-text">
                  <strong>{APP_CONFIG.name}</strong>
                  <small>v{APP_CONFIG.release} · all menus</small>
                </div>
                <button type="button" className="menusheet-close" onClick={() => setMenuOpen(false)} aria-label="Close menu">
                  <span className="material-symbols-outlined">close</span>
                </button>
              </div>

              <div className="menusheet-grid">
                {groups.map((group) => (
                  <section className="menusheet-group" key={group.label}>
                    <h3>{group.label}</h3>
                    <ul>
                      {group.items.map((item) => (
                        <li key={item.href}>
                          <Link
                            href={item.href}
                            className={cn("menusheet-item", activePill(item.href) && "is-active")}
                            aria-current={activePill(item.href) ? "page" : undefined}
                            onClick={() => setMenuOpen(false)}
                          >
                            <span className="material-symbols-outlined">{item.icon}</span>
                            <span className="menusheet-item-label">{item.label}</span>
                          </Link>
                        </li>
                      ))}
                    </ul>
                  </section>
                ))}
                {mediaItems.length > 0 && (
                  <section className="menusheet-group">
                    <h3>Media Services</h3>
                    <ul>
                      {mediaItems.map((item) => (
                        <li key={item.href}>
                          <Link
                            href={item.href}
                            className={cn("menusheet-item", activePill(item.href) && "is-active")}
                            aria-current={activePill(item.href) ? "page" : undefined}
                            onClick={() => setMenuOpen(false)}
                          >
                            <span className="material-symbols-outlined">{item.icon}</span>
                            <span className="menusheet-item-label">{item.label}</span>
                          </Link>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}
              </div>
            </nav>
          )}
        </div>
      </header>

      {paletteOpen && (
        <div
          className="jump-overlay"
          role="dialog"
          aria-modal="true"
          aria-label="Jump to a menu"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setPaletteOpen(false);
          }}
        >
          <div className="jump-box">
            <div className="jump-input-row">
              <span className="material-symbols-outlined">search</span>
              <input
                ref={paletteInputRef}
                type="text"
                value={paletteQuery}
                onChange={(e) => setPaletteQuery(e.target.value)}
                onKeyDown={onPaletteKeyDown}
                placeholder="Search menus, pages, media…"
                aria-label="Search menus"
              />
              <kbd>esc</kbd>
            </div>
            <ul className="jump-list" role="listbox">
              {paletteItems.length === 0 ? (
                <li className="jump-empty">No menu matches “{paletteQuery}”.</li>
              ) : (
                paletteItems.map((item, i) => (
                  <li key={item.href + item.label} role="option" aria-selected={i === paletteIndex}>
                    <Link
                      href={item.href}
                      className={cn("jump-item", i === paletteIndex && "is-sel")}
                      onMouseEnter={() => setPaletteIndex(i)}
                      onClick={() => setPaletteOpen(false)}
                    >
                      <span className="material-symbols-outlined">{item.icon}</span>
                      <span className="jump-item-label">{item.label}</span>
                      <span className="jump-item-group">{item.group || "Menu"}</span>
                    </Link>
                  </li>
                ))
              )}
            </ul>
            <p className="jump-foot">
              <kbd>↑</kbd>
              <kbd>↓</kbd> move · <kbd>↵</kbd> open · <kbd>⌘K</kbd> toggle
            </p>
          </div>
        </div>
      )}
    </>
  );
}

Header.propTypes = {
  onMenuClick: PropTypes.func,
  showMenuButton: PropTypes.bool,
};

function HeaderSearch() {
  const visible = useHeaderSearchStore((s) => s.visible);
  const query = useHeaderSearchStore((s) => s.query);
  const placeholder = useHeaderSearchStore((s) => s.placeholder);
  const setQuery = useHeaderSearchStore((s) => s.setQuery);

  if (!visible) return null;

  return (
    <div className="md-search-shell topbar-search relative min-w-0 max-sm:hidden">
      <span className="material-symbols-outlined pointer-events-none">manage_search</span>
      <input
        type="text"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder={placeholder}
        className="md-search-bare"
      />
      {query && (
        <button
          type="button"
          onClick={() => setQuery("")}
          className="topbar-search-clear"
          aria-label="Clear search"
        >
          <span className="material-symbols-outlined">cancel</span>
        </button>
      )}
    </div>
  );
}
