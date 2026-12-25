"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { APP_CONFIG, GITHUB_CONFIG } from "@/shared/constants/appConfig";

const MEDIA_LABELS = {
  embedding: "Embeddings",
  image: "Image Generation",
  imageToText: "Image to Text",
  tts: "Text to Speech",
  stt: "Speech to Text",
  webSearch: "Web Search",
  webFetch: "Web Fetch",
  web: "Web Search & Fetch",
  video: "Video",
  music: "Music",
  systemone: "System One",
};

const STATIC_ROUTES = [
  ["/dashboard/endpoint", "Traffic", "Endpoint & Keys"],
  ["/dashboard/providers", "Traffic", "Provider Connections"],
  ["/dashboard/combos", "Traffic", "Model Routes"],
  ["/dashboard/usage", "Observe", "Usage & Analytics"],
  ["/dashboard/quota", "Observe", "Quota Tracker"],
  ["/dashboard/logs", "Observe", "Activity Logs"],
  ["/dashboard/request-debug", "Observe", "Request Debug"],
  ["/dashboard/translator", "Observe", "Translator"],
  ["/dashboard/model-editor", "Build", "Model Studio"],
  ["/dashboard/skills", "Build", "Skill Studio"],
  ["/dashboard/arena", "Build", "Model Lab"],
  ["/dashboard/auto-harvester", "Build", "Provider Discovery"],
  ["/dashboard/cli-tools", "Build", "CLI Integrations"],
  ["/dashboard/token-saver", "Build", "Request Optimizer"],
  ["/dashboard/basic-chat", "Build", "Basic Chat"],
  ["/dashboard/proxy-pools", "Instance", "Network Pools"],
  ["/dashboard/profile", "Instance", "Instance Settings"],
  ["/dashboard/experiments", "Instance", "Labs & Experiments"],
  ["/dashboard/changelog", "Instance", "Changelog"],
  ["/dashboard/api-key-usage", "Instance", "API Key Usage"],
];

function describe(pathname) {
  if (!pathname || pathname === "/dashboard") return { section: null, page: "Overview" };

  if (pathname.startsWith("/dashboard/media-providers")) {
    const rest = pathname.replace("/dashboard/media-providers", "").replace(/^\//, "");
    const kind = rest.split("/")[0];
    return { section: "Media Services", page: (kind && MEDIA_LABELS[kind]) || "Media Providers" };
  }

  for (const [href, section, page] of STATIC_ROUTES) {
    if (pathname === href || pathname.startsWith(`${href}/`)) return { section, page };
  }

  const slug = pathname.split("/").filter(Boolean).pop() || "Overview";
  const pretty = slug.replace(/-/g, " ").replace(/\b\w/g, (m) => m.toUpperCase());
  return { section: "Dashboard", page: pretty };
}

function openMenuSearch() {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "k",
      code: "KeyK",
      metaKey: true,
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    })
  );
}

function useCopyState() {
  const [copied, setCopied] = useState(false);
  const copy = useCallback((text) => {
    if (!text) return;
    const mark = () => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    };
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(mark).catch(mark);
    else mark();
  }, []);
  return [copied, copy];
}

function useBaseUrl() {
  const [base, setBase] = useState("");
  useEffect(() => {
    setBase(window.location.origin);
  }, []);
  return base;
}

export function PageActions() {
  const pathname = usePathname() || "/dashboard";
  const { section, page } = describe(pathname);
  const base = useBaseUrl();
  const [copied, copy] = useCopyState();

  return (
    <section className="neo-actionbar" aria-label="Page actions">
      <nav className="neo-crumbs" aria-label="Breadcrumb">
        <Link href="/dashboard">Dashboard</Link>
        {section ? (
          <>
            <span className="neo-crumb-sep" aria-hidden="true">/</span>
            <span>{section}</span>
          </>
        ) : null}
        <span className="neo-crumb-sep" aria-hidden="true">/</span>
        <strong>{page}</strong>
        <span className="neo-crumb-status">
          <i aria-hidden="true" />
          Live
        </span>
      </nav>
      <div className="neo-actionbar-btns">
        <button type="button" onClick={() => copy(`${base}/v1`)} title={base ? `${base}/v1` : "API base URL"}>
          <span className="material-symbols-outlined" aria-hidden="true">content_copy</span>
          {copied ? "Copied" : "Copy base URL"}
        </button>
        <Link href="/dashboard/endpoint">
          <span className="material-symbols-outlined" aria-hidden="true">api</span>
          API reference
        </Link>
        <Link href="/dashboard/changelog">
          <span className="material-symbols-outlined" aria-hidden="true">new_releases</span>
          Changelog
        </Link>
        <button type="button" onClick={openMenuSearch}>
          <span className="material-symbols-outlined" aria-hidden="true">search</span>
          Search
          <kbd>⌘K</kbd>
        </button>
      </div>
    </section>
  );
}

export function PageEndcap() {
  const base = useBaseUrl();
  const [copied, copy] = useCopyState();
  const [hidden, setHidden] = useState(false);

  useEffect(() => {
    try {
      if (window.localStorage.getItem("neo.endcap.hidden") === "1") setHidden(true);
    } catch (_err) {
      /* storage unavailable: keep the block visible */
    }
  }, []);

  const hide = () => {
    setHidden(true);
    try {
      window.localStorage.setItem("neo.endcap.hidden", "1");
    } catch (_err) {
      /* ignore */
    }
  };

  if (hidden) return null;

  return (
    <section className="neo-endcap" aria-label="Instance reference">
      <article className="neo-card">
        <header className="neo-card-head">
          <h2>
            <span className="material-symbols-outlined" aria-hidden="true">dns</span>
            This instance
          </h2>
          <button type="button" className="neo-endcap-hide" onClick={hide} title="Hide this block on every page">
            Hide
          </button>
        </header>
        <dl className="neo-facts">
          <div>
            <dt>Release</dt>
            <dd>v{APP_CONFIG.release}</dd>
          </div>
          <div>
            <dt>Mode</dt>
            <dd>self-hosted</dd>
          </div>
          <div>
            <dt>Base URL</dt>
            <dd>
              <code>{base ? `${base}/v1` : "/v1"}</code>
            </dd>
          </div>
          <div>
            <dt>Chat route</dt>
            <dd>
              <code>/v1/chat/completions</code>
            </dd>
          </div>
        </dl>
        <div className="neo-card-actions">
          <button type="button" onClick={() => copy(`${base}/v1`)}>
            <span className="material-symbols-outlined" aria-hidden="true">content_copy</span>
            {copied ? "Copied" : "Copy base URL"}
          </button>
          <Link href="/dashboard/endpoint">Endpoint &amp; keys</Link>
          <Link href="/dashboard/profile">Instance settings</Link>
        </div>
      </article>

      <article className="neo-card">
        <header className="neo-card-head">
          <h2>
            <span className="material-symbols-outlined" aria-hidden="true">keyboard</span>
            Keyboard
          </h2>
        </header>
        <ul className="neo-kbd-list">
          <li>
            <span className="neo-keys"><kbd>⌘</kbd><kbd>K</kbd></span>
            <span>Jump to any menu</span>
          </li>
          <li>
            <span className="neo-keys"><kbd>↑</kbd><kbd>↓</kbd></span>
            <span>Move through results</span>
          </li>
          <li>
            <span className="neo-keys"><kbd>↵</kbd></span>
            <span>Open the highlighted page</span>
          </li>
          <li>
            <span className="neo-keys"><kbd>Esc</kbd></span>
            <span>Close dialogs and search</span>
          </li>
        </ul>
        <div className="neo-card-actions">
          <button type="button" onClick={openMenuSearch}>
            <span className="material-symbols-outlined" aria-hidden="true">search</span>
            Open menu search
          </button>
        </div>
      </article>

      <article className="neo-card">
        <header className="neo-card-head">
          <h2>
            <span className="material-symbols-outlined" aria-hidden="true">troubleshoot</span>
            Trace a call
          </h2>
        </header>
        <p className="neo-card-copy">
          Every request this instance routes can be followed end to end: open the activity log to see what
          finished, then the request debugger to inspect the exact payload, headers and upstream answer
          before you change a route.
        </p>
        <div className="neo-card-actions">
          <Link href="/dashboard/logs">Activity logs</Link>
          <Link href="/dashboard/request-debug">Request debug</Link>
          <a href={GITHUB_CONFIG.repoUrl} target="_blank" rel="noopener noreferrer">
            GitHub
          </a>
        </div>
      </article>
    </section>
  );
}
