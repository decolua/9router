import io, re, sys

p = "src/app/(dashboard)/dashboard/providers/[id]/page.js"
lines = open(p).read().split("\n")

start = next(i for i, l in enumerate(lines) if l.rstrip() == "  return (" and i > 1600)
end = next(i for i, l in enumerate(lines) if "providerInfo.deprecated && (" in l and i > start)

new = r'''  const consoleModels = Array.isArray(models) ? models.filter((m) => { const k = getModelKind(m); return !k || k === "llm"; }) : [];
  const consoleModelTotal = consoleModels.length;
  const finderRows = modelFilter.trim()
    ? consoleModels.filter((m) => `${m.id} ${m.name || ""}`.toLowerCase().includes(modelFilter.trim().toLowerCase()))
    : consoleModels;
  const providerBaseUrl =
    providerInfo.transport?.baseUrl || providerInfo.baseUrl || providerInfo.website || "";
  const endpointSnippet = [
    `curl -X POST ${providerBaseUrl ? providerBaseUrl.replace(/\/$/, "") : "https://your-9router-host"}/v1/chat/completions \`,
    `  -H "Authorization: Bearer ***" \`,
    `  -H "Content-Type: application/json" \`,
    `  -d '{"model":"${(consoleModels[0] && consoleModels[0].id) || "your-model"}","messages":[{"role":"user","content":"ping"}]}'`,
  ].join("\n");

  return (
    <div className="provider-surface provider-console px-1 sm:px-0">
      <header className="pc-rail">
        <Link
          href="/dashboard/providers"
          title="Back to Providers"
          className="pc-rail-back"
        >
          <span className="material-symbols-outlined text-[16px]">arrow_back</span>
        </Link>

        <div className="pc-logo">
          {headerImgError || !getHeaderIconPath() ? (
            <span style={{ color: providerInfo.color }}>
              {providerInfo.textIcon || providerInfo.id.slice(0, 2).toUpperCase()}
            </span>
          ) : (
            <Image
              src={getHeaderIconPath()}
              alt={providerInfo.name}
              width={22}
              height={22}
              onError={() => {
                markProviderIconMissing(providerInfo.id);
                setHeaderImgError(true);
              }}
              loading="lazy"
              decoding="async"
            />
          )}
        </div>

        <div className="pc-id">
          <div className="pc-name" title={providerInfo.name}>{providerInfo.name}</div>
          <div className="pc-chips">
            <span className="pc-chip">{providerId}</span>
            <span className={`pc-chip ${connections.length > 0 ? "pc-chip--live" : "pc-chip--idle"}`}>
              {connections.length} conn{connections.length === 1 ? "" : "s"}
            </span>
            {providerInfo.category && <span className="pc-chip">{providerInfo.category}</span>}
            {providerInfo.authType && <span className="pc-chip">{providerInfo.authType}</span>}
          </div>
        </div>

        <div className="pc-rail-actions">
          {providerId === "opencode" && (
            <button
              type="button"
              onClick={() => {
                setSelectedLaneMode(opencodeCliMode);
                setLaneBannerOpen(true);
              }}
              disabled={switchingLane}
              title={opencodeCliMode ? "Lane: CLI — click to switch" : "Lane: Direct — click to switch"}
              className={`flex size-7 shrink-0 items-center justify-center rounded-lg border transition-all ${
                opencodeCliMode
                  ? "border-brand-500/50 bg-brand-500/15 text-brand-500 hover:bg-brand-500/25"
                  : "border-border/60 bg-surface text-text-muted hover:text-text-main hover:border-border"
              }`}
            >
              <span className="material-symbols-outlined text-[16px]">build_circle</span>
            </button>
          )}
          {(providerInfo.notice?.apiKeyUrl || providerInfo.notice?.signupUrl || providerInfo.website) && (
            <a
              href={providerInfo.notice?.apiKeyUrl || providerInfo.notice?.signupUrl || providerInfo.website}
              target="_blank"
              rel="noopener noreferrer"
              className="pc-tab"
            >
              <span className="material-symbols-outlined text-[13px]">launch</span>
              {isWebCookie ? "Open Web" : providerInfo.notice?.apiKeyUrl ? "Get API Key" : "Learn more"}
            </a>
          )}
        </div>
      </header>

      <nav className="pc-tabs">
        <a className="pc-tab" href="#pc-connections">
          <span className="material-symbols-outlined text-[13px]">key</span> Connections
        </a>
        <a className="pc-tab" href="#pc-models">
          <span className="material-symbols-outlined text-[13px]">deployed_code</span> Models
        </a>
        <a className="pc-tab" href="#pc-endpoint">
          <span className="material-symbols-outlined text-[13px]">terminal</span> Endpoint
        </a>
        <a className="pc-tab" href="/dashboard/usage">
          <span className="material-symbols-outlined text-[13px]">monitoring</span> Usage
        </a>
      </nav>

      <div className="pc-grid">
        <aside className="pc-side">
          <div className="pc-card">
            <div className="pc-card-head">
              <span className="material-symbols-outlined text-[13px]">badge</span> Provider
            </div>
            <dl className="m-0">
              <div className="pc-kv"><dt>ID</dt><dd>{providerId}</dd></div>
              <div className="pc-kv"><dt>Auth</dt><dd>{providerInfo.authType || "apiKey"}</dd></div>
              <div className="pc-kv"><dt>Category</dt><dd>{providerInfo.category || "—"}</dd></div>
              <div className="pc-kv"><dt>Models</dt><dd>{consoleModelTotal}</dd></div>
              <div className="pc-kv"><dt>Live</dt><dd>{connections.length}</dd></div>
            </dl>
          </div>

          <div className="pc-card" id="pc-endpoint">
            <div className="pc-card-head">
              <span className="material-symbols-outlined text-[13px]">terminal</span> Quick Request
            </div>
            <code className="pc-code">{endpointSnippet}</code>
            <button
              type="button"
              className="pc-tab mt-2 w-full justify-center"
              onClick={() => {
                if (typeof navigator !== "undefined" && navigator.clipboard) {
                  navigator.clipboard.writeText(endpointSnippet).catch(() => {});
                }
              }}
            >
              <span className="material-symbols-outlined text-[13px]">content_copy</span> Copy cURL
            </button>
          </div>

          <div className="pc-card">
            <div className="pc-card-head">
              <span className="material-symbols-outlined text-[13px]">travel_explore</span> Model Finder
              <span className="pc-finder-count ml-auto">{finderRows.length}/{consoleModelTotal}</span>
            </div>
            <input
              value={modelFilter}
              onChange={(e) => setModelFilter(e.target.value)}
              placeholder="Filter models…"
              className="pc-finder-input"
            />
            <div className="pc-finder-list">
              {finderRows.slice(0, 60).map((m) => (
                <button
                  key={m.id}
                  type="button"
                  title={`Copy ${m.id}`}
                  className="pc-finder-row"
                  onClick={() => {
                    if (typeof navigator !== "undefined" && navigator.clipboard) {
                      navigator.clipboard.writeText(m.id).catch(() => {});
                    }
                  }}
                >
                  <span>{m.id}</span>
                  <span className="material-symbols-outlined text-[12px]">content_copy</span>
                </button>
              ))}
              {finderRows.length === 0 && (
                <p className="text-[10px] text-text-muted m-0 py-1">No model matches “{modelFilter}”.</p>
              )}
            </div>
          </div>
        </aside>

        <div className="pc-main">
'''

lines[start:end] = new.rstrip("\n").split("\n") + [""]
open(p, "w").write("\n".join(lines))
print("spliced", start + 1, end)
