"use client";

import { useState, useLayoutEffect, useEffectEvent, useRef } from "react";
import PropTypes from "prop-types";
import { ConfirmModal, Modal, Input, Button, Badge } from "@/shared/components";

const DEFAULT_BASE_URL = "https://api.openai.com/v1";

function usableBaseUrl(value) {
  const url = typeof value === "string" ? value.trim() : "";
  return /^https?:\/\//i.test(url) && !/\*{3,}|•{3,}|…|\[redacted\]|<redacted>/i.test(url) ? url : "";
}

// Dual-mode modal: edit when `node` provided, add otherwise
export default function AddCustomEmbeddingModal({ isOpen, onClose, onCreated, onSaved, node, connectionIds, reloadVersion = 0, reloading, onReload }) {
  const isEdit = !!node;
  const [formData, setFormData] = useState({
    name: "",
    prefix: "",
    baseUrl: isEdit ? usableBaseUrl(node.baseUrl) : DEFAULT_BASE_URL,
  });
  const [submitting, setSubmitting] = useState(false);
  const [checkKey, setCheckKey] = useState("");
  const [checkModelId, setCheckModelId] = useState("");
  const [validating, setValidating] = useState(false);
  const [validationResult, setValidationResult] = useState(null);

  const [conflict, setConflict] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const originalBaseUrl = usableBaseUrl(node?.baseUrl);
  const baseUrl = usableBaseUrl(formData.baseUrl);

  const session = useRef(null);

  const invalidateCheck = () => {
    if (session.current) {
      session.current.revision += 1;
      session.current.check = null;
    }
    setValidationResult(null);
    setValidating(false);
  };

  const closeForm = () => {
    session.current = null;
    onClose();
  };

  // Only an explicit reload in the same edit session can retain the draft.
  const draftNode = useRef(null);
  const initializeDraft = useEffectEvent(() => {
    const verified = Array.isArray(connectionIds) &&
      connectionIds.every((id) => typeof id === "string" && id.trim() && id === id.trim()) &&
      new Set(connectionIds).size === connectionIds.length;
    session.current = {
      revision: 0, check: null, saving: false, originalBaseUrl, updatedAt: node?.updatedAt,
      connectionIds: verified ? [...connectionIds] : null,
    };
    const retain = isEdit && reloadVersion > 0 && draftNode.current === node.id;
    draftNode.current = node?.id ?? null;
    if (retain) return;
    setCheckKey("");
    setCheckModelId("");
    if (isEdit) {
      setFormData({
        name: node.name || "",
        prefix: node.prefix || "",
        baseUrl: originalBaseUrl,
      });
    } else {
      setFormData({ name: "", prefix: "", baseUrl: DEFAULT_BASE_URL });
    }
  });

  useLayoutEffect(() => {
    setConflict(false);
    setConfirming(false);
    setSubmitting(false);
    setValidating(false);
    setValidationResult(null);
    if (!isOpen) {
      draftNode.current = null;
      setCheckKey("");
      setCheckModelId("");
      setFormData({ name: "", prefix: "", baseUrl: DEFAULT_BASE_URL });
      return;
    }
    initializeDraft();
    return () => { session.current = null; };
  }, [isOpen, isEdit, node?.id, reloadVersion]);

  const handleSubmit = async () => {
    const current = session.current;
    if (!current || conflict || reloading || current.saving) return;
    const revision = current.revision;
    const isCurrent = () => session.current === current && current.revision === revision;
    const destinationChanged = isEdit && baseUrl !== current.originalBaseUrl;
    if (isEdit && (!node.id || typeof current.updatedAt !== "string" || !current.updatedAt.trim() ||
        current.updatedAt !== node.updatedAt || current.originalBaseUrl !== originalBaseUrl ||
        ((destinationChanged || reloadVersion > 0) && (!current.connectionIds || !Array.isArray(connectionIds) ||
          current.connectionIds.length !== connectionIds.length ||
          current.connectionIds.some((id, index) => id !== connectionIds[index]))))) {
      setConfirming(false);
      setConflict(true);
      return;
    }
    if (baseUrl && (destinationChanged || reloadVersion > 0) && !confirming) {
      setConfirming(true);
      return;
    }
    setConfirming(false);
    if (!formData.name.trim() || !formData.prefix.trim() || !baseUrl) return;
    current.saving = true;
    setSubmitting(true);
    try {
      const url = isEdit ? `/api/provider-nodes/${encodeURIComponent(node.id)}` : "/api/provider-nodes";
      const method = isEdit ? "PUT" : "POST";
      const payload = {
        updatedAt: current.updatedAt,
        name: formData.name,
        prefix: formData.prefix,
        baseUrl,
      };
      if (destinationChanged) payload.connectionIds = current.connectionIds;
      if (!isEdit) payload.type = "custom-embedding";

      const res = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (isEdit && res.status === 409) {
        if (session.current === current) setConflict(true);
        return;
      }
      const data = await res.json();
      if (isCurrent() && res.ok && data?.node?.id && (!isEdit || data.node.id === node.id)) {
        if (isEdit) onSaved?.(data.node);
        else onCreated?.(data.node);
      }
    } catch {
      if (isCurrent()) console.error("Error saving custom embedding node");
    } finally {
      current.saving = false;
      if (session.current === current) setSubmitting(false);
    }
  };

  const handleValidate = async () => {
    if (!baseUrl || !checkKey || validating || !checkModelId.trim()) return;
    const current = session.current;
    if (!current || current.check) return;
    const check = {};
    current.check = check;
    const isCurrent = () => session.current === current && current.check === check;
    setValidationResult(null);
    setValidating(true);
    try {
      const res = await fetch("/api/provider-nodes/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          baseUrl,
          apiKey: checkKey,
          type: "custom-embedding",
          modelId: checkModelId.trim() || undefined,
        }),
      });
      const data = await res.json();
      if (!isCurrent()) return;
      setValidationResult({ valid: res.ok && data.valid === true, dimensions: Number.isInteger(data.dimensions) ? data.dimensions : null, error: data.error ? "Check failed" : null });
    } catch {
      if (isCurrent()) setValidationResult({ valid: false, error: "Network error" });
    } finally {
      if (isCurrent()) {
        current.check = null;
        setValidating(false);
      }
    }
  };

  const renderValidationResult = () => {
    if (!validationResult) return null;
    const { valid, error, dimensions } = validationResult;
    if (valid) {
      return (
        <>
          <Badge variant="success">Valid</Badge>
          {dimensions && <span className="text-sm text-text-muted">{dimensions} dims</span>}
        </>
      );
    }
    return (
      <div className="flex flex-col gap-1">
        <Badge variant="error">Invalid</Badge>
        {error && <span className="text-sm text-red-500">{error}</span>}
      </div>
    );
  };

  if (isOpen && confirming && node) {
    return (
      <ConfirmModal
        isOpen
        title={baseUrl !== originalBaseUrl ? "Change Base URL?" : "Save draft after reload?"}
        message={
          <span className="break-all">
            {baseUrl !== originalBaseUrl
              ? "All existing connections for this node will use the new destination. Requests and stored API keys may be sent there. Only continue if you trust it."
              : "Saving your draft may overwrite newer changes."}
            <br />Connections ({connectionIds?.length}): {connectionIds?.join(", ") || "None"}
          </span>
        }
        confirmText={baseUrl !== originalBaseUrl ? "Change and save" : "Confirm and save"}
        onConfirm={handleSubmit}
        onClose={() => setConfirming(false)}
      />
    );
  }

  return (
    <Modal isOpen={isOpen} title={isEdit ? "Edit Custom Embedding" : "Add Custom Embedding"} onClose={closeForm}>
      <div className="flex flex-col gap-4">
        <Input
          label="Name"
          value={formData.name}
          onChange={(e) => {
            if (session.current) session.current.revision += 1;
            setFormData({ ...formData, name: e.target.value });
          }}
          placeholder="Voyage AI"
          hint="Required. A friendly label for this embedding provider."
        />
        <Input
          label="Prefix"
          value={formData.prefix}
          onChange={(e) => {
            if (session.current) session.current.revision += 1;
            setFormData({ ...formData, prefix: e.target.value });
          }}
          placeholder="voyage"
          hint="Required. Used as the provider prefix for model IDs (e.g. voyage/voyage-3)."
        />
        <Input
          label="Base URL"
          value={formData.baseUrl}
          onChange={(e) => {
            invalidateCheck();
            setFormData({ ...formData, baseUrl: e.target.value });
          }}
          placeholder={isEdit ? "Enter the full base URL" : "https://api.voyageai.com/v1"}
          hint={isEdit && !originalBaseUrl ? "Stored URL hidden. Re-enter a trusted base URL to check or save." : "Most embedding APIs are OpenAI-compatible: Voyage, Cohere, Jina, Mistral, Together..."}
        />
        <Input
          label="API Key (for Check)"
          type="password"
          value={checkKey}
          onChange={(e) => {
            invalidateCheck();
            setCheckKey(e.target.value);
          }}
        />
        <Input
          label="Model ID (for Check)"
          value={checkModelId}
          onChange={(e) => {
            invalidateCheck();
            setCheckModelId(e.target.value);
          }}
          placeholder="e.g. voyage-3, embed-english-v3.0, text-embedding-3-small"
          hint="Required for validation. Will send a test embeddings request."
        />
        <div className="flex items-center gap-3">
          <Button
            onClick={handleValidate}
            disabled={!checkKey || !checkModelId.trim() || validating || !baseUrl}
            variant="secondary"
          >
            {validating ? "Checking..." : "Check"}
          </Button>
          {renderValidationResult()}
        </div>
        {isEdit && !Array.isArray(connectionIds) && !conflict && (
          <p role="alert" className="text-sm text-red-500">
            Could not verify all connections. Reopen Edit before changing the destination.
          </p>
        )}
        {conflict && (
          <div role="alert" className="flex flex-col gap-2 text-sm text-red-500">
            The node or its connections changed or could not be verified. Reload to review the latest data without losing your draft.
            <Button variant="secondary" onClick={onReload} disabled={!onReload || reloading || submitting}>
              {reloading ? "Reloading..." : "Reload and keep draft"}
            </Button>
          </div>
        )}
        {!conflict && reloadVersion > 0 && (
          <p role="status" className="break-all text-sm text-text-muted">
            Draft retained, not saved. Review the current settings before saving: {node.name} · {node.prefix} · {originalBaseUrl || "URL hidden"}.
          </p>
        )}
        <div className="flex gap-2">
          <Button
            onClick={handleSubmit}
            fullWidth
            disabled={!formData.name.trim() || !formData.prefix.trim() || !baseUrl || submitting || conflict ||
              (isEdit && baseUrl !== originalBaseUrl && !Array.isArray(connectionIds))}
          >
            {submitting ? (isEdit ? "Saving..." : "Creating...") : (isEdit ? "Save" : "Create")}
          </Button>
          <Button onClick={closeForm} variant="ghost" fullWidth>Cancel</Button>
        </div>
      </div>
    </Modal>
  );
}

AddCustomEmbeddingModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  onClose: PropTypes.func.isRequired,
  onCreated: PropTypes.func,
  onSaved: PropTypes.func,
  onReload: PropTypes.func,
  reloadVersion: PropTypes.number,
  reloading: PropTypes.bool,
  connectionIds: PropTypes.arrayOf(PropTypes.string),
  node: PropTypes.shape({
    id: PropTypes.string,
    updatedAt: PropTypes.string,
    name: PropTypes.string,
    prefix: PropTypes.string,
    baseUrl: PropTypes.string,
  }),
};
