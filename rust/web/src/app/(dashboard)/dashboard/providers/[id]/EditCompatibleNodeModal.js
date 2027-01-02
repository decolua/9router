"use client";

import { useState, useLayoutEffect, useEffectEvent, useRef } from "react";
import PropTypes from "prop-types";
import { ConfirmModal, Button, Badge, Input, Modal, Select } from "@/shared/components";

function usableBaseUrl(value) {
  const url = typeof value === "string" ? value.trim() : "";
  return /^https?:\/\//i.test(url) && !/\*{3,}|•{3,}|…|\[redacted\]|<redacted>/i.test(url) ? url : "";
}

export default function EditCompatibleNodeModal({ isOpen, node, connectionIds, onSave, onClose, isAnthropic }) {
  const [formData, setFormData] = useState({
    name: "",
    prefix: "",
    apiType: "",
    baseUrl: "",
  });
  const [saving, setSaving] = useState(false);
  const [checkKey, setCheckKey] = useState("");
  const [checkModelId, setCheckModelId] = useState("");
  const [validating, setValidating] = useState(false);
  const [validationResult, setValidationResult] = useState(null);

  const [saveConflict, setConflict] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const originalBaseUrl = usableBaseUrl(node?.baseUrl);
  const baseUrl = usableBaseUrl(formData.baseUrl);
  const missingConnections = !Array.isArray(connectionIds) && !!baseUrl && baseUrl !== originalBaseUrl;
  const conflict = saveConflict || missingConnections;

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

  // Read the latest fields only when opening or switching nodes.
  const initializeDraft = useEffectEvent(() => {
    session.current = { revision: 0, check: null, saving: false, originalBaseUrl, updatedAt: node?.updatedAt };
    setFormData({
      name: node.name || "",
      prefix: node.prefix || "",
      apiType: node.apiType || "",
      baseUrl: originalBaseUrl,
    });
  });

  useLayoutEffect(() => {
    setConflict(false);
    setConfirming(false);
    setSaving(false);
    setValidating(false);
    setValidationResult(null);
    setCheckKey("");
    setCheckModelId("");
    if (!isOpen || !node?.id) return;
    initializeDraft();
    return () => { session.current = null; };
  }, [isOpen, isAnthropic, node?.id]);

  const apiTypeOptions = [
    { value: "chat", label: "Chat Completions" },
    { value: "responses", label: "Responses API" },
  ];

  const hasApiType = isAnthropic || apiTypeOptions.some(({ value }) => value === formData.apiType);

  const handleSubmit = async () => {
    const current = session.current;
    if (!current || conflict || current.saving || !hasApiType) return;
    const revision = current.revision;
    const isCurrent = () => session.current === current && current.revision === revision;
    const destinationChanged = baseUrl !== current.originalBaseUrl || baseUrl !== originalBaseUrl;
    if (destinationChanged && (!Array.isArray(connectionIds) || !current.updatedAt)) {
      setConfirming(false);
      setConflict(true);
      return;
    }
    if (node && baseUrl && destinationChanged && !confirming) {
      setConfirming(true);
      return;
    }
    setConfirming(false);
    if (!formData.name.trim() || !formData.prefix.trim() || !baseUrl) return;
    current.saving = true;
    setSaving(true);
    try {
      const payload = {
        updatedAt: current.updatedAt,
        name: formData.name,
        prefix: formData.prefix,
        baseUrl,
      };
      if (destinationChanged) payload.connectionIds = connectionIds;
      if (!isAnthropic) {
        payload.apiType = formData.apiType;
      }
      const status = await onSave(payload, isCurrent);
      if (status === 409 && session.current === current) setConflict(true);
    } finally {
      current.saving = false;
      if (session.current === current) setSaving(false);
    }
  };

  const handleValidate = async () => {
    if (!hasApiType || !baseUrl || !checkKey || validating) return;
    const current = session.current;
    if (!current || current.check) return;
    const check = {};
    current.check = check;
    const isCurrent = () => session.current === current && current.check === check;
    setValidationResult(null);
    setValidating(true);
    try {
      const res = await fetch("/api/provider-nodes/validate", {
        redirect: "error",
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          baseUrl,
          apiKey: checkKey,
          type: isAnthropic ? "anthropic-compatible" : "openai-compatible",
          modelId: checkModelId.trim() || undefined
        }),
      });
      const data = await res.json();
      if (isCurrent()) setValidationResult(res.ok && data.valid === true ? "success" : "failed");
    } catch {
      if (isCurrent()) setValidationResult("failed");
    } finally {
      if (isCurrent()) {
        current.check = null;
        setValidating(false);
      }
    }
  };

  if (!node) return null;

  if (isOpen && confirming && node) {
    return (
      <ConfirmModal
        isOpen
        title="Change Base URL?"
        message={`This change affects ${connectionIds.length} connection(s), including disabled ones. Requests and stored API keys may be sent to the new destination. Only continue if you trust it.`}
        confirmText="Change and save"
        onConfirm={handleSubmit}
        onClose={() => setConfirming(false)}
      />
    );
  }

  return (
    <Modal isOpen={isOpen} title={`Edit ${isAnthropic ? "Anthropic" : "OpenAI"} Compatible`} onClose={closeForm}>
      <div className="flex flex-col gap-4">
        <Input
          label="Name"
          value={formData.name}
          onChange={(e) => {
            if (session.current) session.current.revision += 1;
            setFormData({ ...formData, name: e.target.value });
          }}
          placeholder={`${isAnthropic ? "Anthropic" : "OpenAI"} Compatible (Prod)`}
          hint="Required. A friendly label for this node."
        />
        <Input
          label="Prefix"
          value={formData.prefix}
          onChange={(e) => {
            if (session.current) session.current.revision += 1;
            setFormData({ ...formData, prefix: e.target.value });
          }}
          placeholder={isAnthropic ? "ac-prod" : "oc-prod"}
          hint="Required. Used as the provider prefix for model IDs."
        />
        {!isAnthropic && (
          <Select
            label="API Type"
            options={apiTypeOptions}
            placeholder="Select an API type to check or save"
            value={hasApiType ? formData.apiType : ""}
            onChange={(e) => {
              invalidateCheck();
              setFormData({ ...formData, apiType: e.target.value });
            }}
          />
        )}
        <Input
          label="Base URL"
          value={formData.baseUrl}
          onChange={(e) => {
            invalidateCheck();
            setFormData({ ...formData, baseUrl: e.target.value });
          }}
          placeholder="Enter the full base URL"
          hint={!originalBaseUrl ? "Stored URL hidden. Re-enter a trusted base URL to check or save." : `Use the base URL (ending in /v1) for your ${isAnthropic ? "Anthropic" : "OpenAI"}-compatible API.`}
        />
        <div className="flex gap-2">
          <Input
            label="API Key (for Check)"
            type="password"
            value={checkKey}
            onChange={(e) => {
              invalidateCheck();
              setCheckKey(e.target.value);
            }}
            className="flex-1"
          />
          <div className="pt-6">
            <Button onClick={handleValidate} disabled={!hasApiType || !checkKey || validating || !baseUrl} variant="secondary">
              {validating ? "Checking..." : "Check"}
            </Button>
          </div>
        </div>
        <Input
          label="Model ID (optional)"
          value={checkModelId}
          onChange={(e) => {
            invalidateCheck();
            setCheckModelId(e.target.value);
          }}
          placeholder="e.g. my-model-id"
          hint="If provider lacks /models endpoint, enter a model ID to validate via chat/completions instead."
        />
        {validationResult && (
          <Badge variant={validationResult === "success" ? "success" : "error"}>
            {validationResult === "success" ? "Valid" : "Invalid"}
          </Badge>
        )}
        {conflict && (
          <p role="alert" className="text-sm text-red-500">
            The node or its connections changed or could not be verified. Your draft was not saved. Copy your changes, reload, then review and confirm again.
          </p>
        )}
        <div className="flex gap-2">
          <Button onClick={handleSubmit} fullWidth disabled={!hasApiType || !formData.name.trim() || !formData.prefix.trim() || !baseUrl || saving || conflict}>
            {saving ? "Saving..." : "Save"}
          </Button>
          <Button onClick={closeForm} variant="ghost" fullWidth>
            Cancel
          </Button>
        </div>
      </div>
    </Modal>
  );
}

EditCompatibleNodeModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  node: PropTypes.shape({
    id: PropTypes.string,
    updatedAt: PropTypes.string,
    name: PropTypes.string,
    prefix: PropTypes.string,
    apiType: PropTypes.string,
    baseUrl: PropTypes.string,
  }),
  connectionIds: PropTypes.arrayOf(PropTypes.string.isRequired),
  onSave: PropTypes.func.isRequired,
  onClose: PropTypes.func.isRequired,
  isAnthropic: PropTypes.bool,
};
