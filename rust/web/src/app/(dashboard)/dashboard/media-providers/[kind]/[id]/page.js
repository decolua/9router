"use client";

import { useParams, notFound, useRouter } from "@/navigation.jsx";
import Link from "@/link.jsx";
import { useState, useEffect } from "react";
import { Card, Badge, Button, AddCustomEmbeddingModal, NoAuthProxyCard, ProviderInfoCard } from "@/shared/components";
import ProviderIcon from "@/shared/components/ProviderIcon";
import { MEDIA_PROVIDER_KINDS, AI_PROVIDERS, OAUTH_PROVIDERS, isCustomEmbeddingProvider } from "@/shared/constants/providers";
import ConnectionsCard from "@/app/(dashboard)/dashboard/providers/components/ConnectionsCard";
import { WEB_LOGIN_PROVIDERS } from "@/app/(dashboard)/dashboard/providers/components/WebLoginButton";
import ModelsCard from "@/app/(dashboard)/dashboard/providers/components/ModelsCard";
import { KIND_EXAMPLE_CONFIG } from "./components/exampleShared";
import { EmbeddingExampleCard } from "./components/EmbeddingExampleCard";
import { TtsExampleCard } from "./components/TtsExampleCard";
import { GenericExampleCard } from "./components/GenericExampleCard";
import { SttExampleCard } from "./components/SttExampleCard";

async function loadConnectionIds(id, signal) {
  const list = await fetch("/api/providers", { cache: "no-store", signal });
  if (list.status !== 200) throw new Error("Incomplete connection list");
  const { connections } = await list.json();
  if (!Array.isArray(connections) || connections.some((c) =>
    typeof c?.id !== "string" || !c.id.trim() || c.id !== c.id.trim() || typeof c.provider !== "string" || !c.provider.trim() || c.provider !== c.provider.trim()
  ) || new Set(connections.map((c) => c.id)).size !== connections.length) {
    throw new Error("Invalid connection list");
  }
  return connections.filter((c) => c.provider === id).map((c) => c.id);
}

// MediaProviderDetailPage
export default function MediaProviderDetailPage() {
  const { kind, id } = useParams();
  return <MediaProviderDetail key={`${kind}/${id}`} kind={kind} id={id} />;
}

function MediaProviderDetail({ kind, id }) {
  const router = useRouter();
  const kindConfig = MEDIA_PROVIDER_KINDS.find((k) => k.id === kind);
  const isCustom = isCustomEmbeddingProvider(id) && kind === "embedding";

  const [customNode, setCustomNode] = useState(null);
  const [customLoading, setCustomLoading] = useState(isCustom);
  const [editSnapshot, setEditSnapshot] = useState(null);
  const [opening, setOpening] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [actionController, setActionController] = useState(null);

  useEffect(() => {
    if (!isCustom) return;
    const controller = new AbortController();
    setActionController(controller);
    return () => controller.abort();
  }, [isCustom, id]);

  const busy = opening || deleting || !!editSnapshot || !actionController || actionController.signal.aborted;

  const loadEditSnapshot = async (previous = null) => {
    if (previous ? previous.node.id !== id || opening || deleting : busy) return;
    const { signal } = actionController;
    setOpening(true);
    try {
      const [response, connectionIds] = await Promise.all([
        fetch("/api/provider-nodes", { cache: "no-store", signal }),
        // A failed list still permits a rename, never a destination change.
        loadConnectionIds(id, signal).catch(() => null),
      ]);
      if (response.status !== 200) throw new Error("Incomplete node list");
      const { nodes } = await response.json();
      const matches = Array.isArray(nodes) && nodes.filter((n) => n?.id === id);
      const node = matches?.[0];
      if (matches.length !== 1 || node?.type !== "custom-embedding" ||
          typeof node.updatedAt !== "string" || !node.updatedAt.trim()) {
        throw new Error("Invalid node");
      }
      if (signal.aborted) return;
      if (previous && !connectionIds) throw new Error("Cannot refresh connections");
      const snapshot = { node, connectionIds, reloadVersion: previous ? previous.reloadVersion + 1 : 0 };
      setEditSnapshot((active) => active === previous ? snapshot : active);
      if (!previous) setCustomNode(node);
    } catch {
      if (!signal.aborted) alert("Cannot verify this node. Reload and review it before editing.");
    } finally {
      if (!signal.aborted) setOpening(false);
    }
  };

  const handleDeleteCustom = async () => {
    if (busy) return;
    const { signal } = actionController;
    const updatedAt = customNode?.updatedAt;
    if (customNode?.id !== id || typeof updatedAt !== "string" || !updatedAt.trim()) {
      alert("Cannot verify this node. Reload and review it before deleting.");
      return;
    }

    setDeleting(true);
    let confirmed = false;
    try {
      const connectionIds = await loadConnectionIds(id, signal);
      if (signal.aborted || !confirm(`Delete Custom Embedding “${customNode.name || id}” and all its connections (${connectionIds.length})?`)) return;
      confirmed = true;
      const res = await fetch(`/api/provider-nodes/${encodeURIComponent(id)}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ updatedAt, connectionIds }),
        signal,
      });
      if (signal.aborted) return;
      if (res.status === 409) {
        alert("The node or its connections changed. Reload and review them before deleting again.");
        return;
      }
      if (!res.ok) throw new Error("Delete failed");
      router.push(`/dashboard/media-providers/${kind}`);
    } catch {
      if (!signal.aborted) alert(confirmed
        ? "Could not confirm deletion. Reload to check the node before retrying."
        : "Could not verify all connections. Nothing was deleted. Please try again.");
    } finally {
      if (!signal.aborted) setDeleting(false);
    }
  };

  // Fetch custom node info from API for custom embedding nodes
  useEffect(() => {
    if (!isCustom) return;
    let cancelled = false;
    fetch("/api/provider-nodes", { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => {
        if (cancelled) return;
        setCustomNode((d.nodes || []).find((n) => n.id === id) || null);
        setCustomLoading(false);
      })
      .catch(() => { if (!cancelled) setCustomLoading(false); });
    return () => { cancelled = true; };
  }, [id, isCustom]);

  if (!kindConfig) return notFound();

  const builtInProvider = AI_PROVIDERS[id];

  // For custom embedding nodes, build a synthetic provider object
  const provider = isCustom
    ? (customNode ? { id, name: customNode.name || "Custom Embedding", color: "#6366F1", textIcon: "CE" } : null)
    : builtInProvider;

  if (!isCustom && !builtInProvider) return notFound();
  if (isCustom && !customLoading && !customNode) return notFound();
  if (isCustom && customLoading) {
    return <div className="text-text-muted text-sm py-12 text-center">Loading...</div>;
  }

  const kinds = isCustom ? ["embedding"] : (provider.serviceKinds ?? ["llm"]);
  if (!isCustom && !kinds.includes(kind)) return notFound();

  return (
    <div className="flex flex-col gap-8">
      {/* Back */}
      <div>
        <Link
          href={`/dashboard/media-providers/${kind}`}
          className="inline-flex items-center gap-1 text-sm text-text-muted hover:text-primary transition-colors mb-4"
        >
          <span className="material-symbols-outlined text-lg">arrow_back</span>
          {kindConfig.label}
        </Link>

        {/* Header */}
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:gap-4">
          <div className="size-12 rounded-lg flex items-center justify-center shrink-0" style={{ backgroundColor: `${provider.color}15` }}>
            <ProviderIcon
              src={`/providers/${provider.id}.png`}
              alt={provider.name}
              size={48}
              className="object-contain rounded-lg max-w-[48px] max-h-[48px]"
              fallbackText={provider.textIcon || provider.id.slice(0, 2).toUpperCase()}
              fallbackColor={provider.color}
            />
          </div>
          <div className="flex-1">
            <div className="flex flex-wrap items-center gap-2 sm:gap-3">
              <h1 className="text-3xl font-semibold tracking-tight">{provider.name}</h1>
              {!isCustom && provider.notice?.apiKeyUrl && (
                <a
                  href={provider.notice.apiKeyUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-xs text-primary hover:underline inline-flex items-center gap-1"
                >
                  <span className="material-symbols-outlined text-sm">open_in_new</span>
                  Get API Key
                </a>
              )}
            </div>
            <div className="flex items-center gap-1.5 mt-1 flex-wrap">
              {isCustom && <Badge variant="default" size="sm">Custom · {customNode?.prefix}</Badge>}
              {kinds.map((k) => (
                <Badge key={k} variant={k === kind ? "primary" : "default"} size="sm">
                  {k.toUpperCase()}
                </Badge>
              ))}
            </div>
          </div>
          {isCustom && (
            <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:items-center">
              <Button size="sm" variant="secondary" icon="edit" disabled={busy} onClick={() => loadEditSnapshot()}>
                Edit
              </Button>
              <Button size="sm" variant="secondary" icon="delete" disabled={busy} onClick={handleDeleteCustom}>
                Delete
              </Button>
            </div>
          )}
        </div>
      </div>

      {/* Kind-specific notice (e.g. codex/image requires Plus) */}
      {!isCustom && provider.kindNotice?.[kind] && (
        <div className="flex items-start gap-3 px-4 py-3 rounded-lg bg-amber-500/10 border border-amber-500/30 text-amber-600 dark:text-amber-400">
          <span className="material-symbols-outlined text-[20px] mt-0.5">warning</span>
          <p className="text-sm">{provider.kindNotice[kind]}</p>
        </div>
      )}

      {/* Provider notice text (only when there's actual text content) */}
      {!isCustom && provider.notice?.text && !provider.deprecated && (
        <div className="flex flex-col gap-2 rounded-lg border border-blue-500/30 bg-blue-500/10 px-3 py-2 sm:flex-row sm:items-center">
          <span className="material-symbols-outlined text-[16px] text-blue-500 shrink-0">info</span>
          <p className="min-w-0 flex-1 text-xs leading-relaxed text-blue-600 dark:text-blue-400">{provider.notice.text}</p>
          {provider.notice.apiKeyUrl && (
            <a
              href={provider.notice.apiKeyUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex justify-center rounded bg-blue-600 px-2 py-1 text-xs font-medium text-white transition-colors hover:bg-blue-700 sm:py-0.5"
            >
              Get API Key →
            </a>
          )}
        </div>
      )}

      {/* Connections */}
      {!isCustom && provider.noAuth ? (
        <NoAuthProxyCard providerId={id} />
      ) : kind === "stt" && OAUTH_PROVIDERS[id] ? (
        <Card>
          <p className="text-sm text-text-muted mb-3">This service shares your existing OAuth connections.</p>
          <Link href={`/dashboard/providers/${id}`} className="text-primary hover:underline">Manage OAuth connections →</Link>
        </Card>
      ) : (
        <ConnectionsCard
          customNode={isCustom ? customNode : null}
          providerId={id}
          isOAuth={false}
          loginProviderId={!isCustom && WEB_LOGIN_PROVIDERS.has(id) ? id : null}
        />
      )}

      {/* Models - hidden for tts/webSearch/webFetch (provider IS the model); custom uses prefix as alias */}
      {kind !== "tts" && kind !== "webSearch" && kind !== "webFetch" && (
        <ModelsCard
          providerId={id}
          kindFilter={kind}
          providerAliasOverride={isCustom ? customNode?.prefix : undefined}
        />
      )}

      {/* Provider Info — config-driven, supports searchConfig, fetchConfig, ttsConfig, embeddingConfig, systemoneConfig, searchViaChat */}
      {!isCustom && (provider.searchConfig || provider.fetchConfig || provider.ttsConfig || provider.sttConfig || provider.embeddingConfig || provider.systemoneConfig || provider.searchViaChat) && (
        <ProviderInfoCard
          config={
            kind === "webFetch" ? provider.fetchConfig
              : kind === "tts" ? provider.ttsConfig
              : kind === "stt" ? provider.sttConfig
              : kind === "embedding" ? provider.embeddingConfig
              : kind === "systemone" ? provider.systemoneConfig
              : provider.searchConfig || { mode: "chat-completions", defaultModel: provider.searchViaChat?.defaultModel, pricingUrl: provider.searchViaChat?.pricingUrl, freeTier: provider.searchViaChat?.freeTier }
          }
          provider={provider}
          title={`${kindConfig.label} Config`}
        />
      )}

      {/* Example — per kind */}
      {kind === "embedding" && (
        <EmbeddingExampleCard providerId={id} customAlias={customNode?.prefix} />
      )}
      {kind === "tts" && <TtsExampleCard providerId={id} />}
      {kind === "stt" && !isCustom && <SttExampleCard providerId={id} />}
      {!isCustom && KIND_EXAMPLE_CONFIG[kind] && <GenericExampleCard providerId={id} kind={kind} />}

      {editSnapshot && (
        <AddCustomEmbeddingModal
          isOpen
          node={editSnapshot.node}
          connectionIds={editSnapshot.connectionIds}
          reloadVersion={editSnapshot.reloadVersion}
          reloading={opening}
          onReload={() => loadEditSnapshot(editSnapshot)}
          onClose={() => setEditSnapshot(null)}
          onSaved={(updated) => {
            if (updated?.id !== id) return;
            setCustomNode(updated);
            setEditSnapshot(null);
          }}
        />
      )}
    </div>
  );
}
