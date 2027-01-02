"use client";

import { useLayoutEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { Button, Badge, Input, Modal, Select } from "@/shared/components";
import { AI_PROVIDERS } from "@/shared/constants/providers";
import { nextConnectionName, planBulkAdd } from "@/shared/utils/bulkAdd";
import AzureDeploymentPoolFields from "@/shared/components/AzureDeploymentPoolFields";
import { parseAzureDeploymentNames } from "@/catalog.js";

const NAME_CONFLICT = "PROVIDER_NAME_CONFLICT";
const NODE_CHANGED = "NODE_CHANGED";
const SAVE_FAILED = "Could not confirm the save. Check your connections before retrying.";
const UNSUPPORTED_VALIDATION = "Provider validation not supported";
const VALIDATION_FAILED = "Could not verify this connection. Nothing was submitted for saving.";

export function connectionFailure(status, data) {
  if (status === 404 || (status === 409 && data?.code === NODE_CHANGED)) return NODE_CHANGED;
  if (status === 409 && data?.code === NAME_CONFLICT) return NAME_CONFLICT;
  return "FAILED";
}

const AWS_NAME_CONFLICT = "An AWS connection with this name already exists. Please choose a different name.";

const BULK_PLACEHOLDER = `name1|sk-key1\nname2|sk-key2\nsk-key-only-auto-named`;

export default function AddApiKeyModal(props) {
  if (!props.isOpen || !props.provider) return null;
  return <ApiKeySession key={props.provider} {...props} />;
}

function ApiKeySession({ isOpen, provider, providerName, isCompatible, nodeUpdatedAt, isAnthropic, authType, authHint, website, proxyPools, isSessionCurrent, existingNames, onSave, onBulkDone, onClose }) {
  const NONE_PROXY_POOL_VALUE = "__none__";
  const isOllamaLocal = provider === "ollama-local";
  const isCookie = authType === "cookie";
  const isXaiApiKey = provider === "xai" && !isCookie;
  const credentialLabel = isCookie ? "Cookie Value" : provider === "qoder" || provider === "qoder-cn" ? "Personal Access Token (PAT)" : "API Key";
  const credentialPlaceholder = isCookie
    ? (provider === "grok-web" ? "sso=xxxxx... or just the raw value" : "eyJhbGciOi...")
    : (isXaiApiKey ? "xai-..." : provider === "qoder" || provider === "qoder-cn" ? "pt-..." : "");

  const isAzure = provider === "azure";
  const isCloudflareAi = provider === "cloudflare-ai";
  // Capability, not identity: gating this on `provider === "bedrock"` left bedrock-xai with no
  // way to enter a profile at all, which is the same mistake as hardcoding the API-key exemption.
  const usesAwsCredentialForm =
    AI_PROVIDERS?.[provider]?.credentialForm === "aws";
  // Registry-declared: names the providerSpecificData field that stands in for an API key, so
  // a provider whose credential lives outside the key field can be saved without one.
  const apiKeyOptionalWith = AI_PROVIDERS?.[provider]?.apiKeyOptionalWith || null;
  const isXiaomiTokenPlan = provider === "xiaomi-tokenplan";
  const providerRegions = AI_PROVIDERS?.[provider]?.regions || null;
  const defaultRegion = AI_PROVIDERS?.[provider]?.defaultRegion || providerRegions?.[0]?.id || "";

  const [formData, setFormData] = useState(() => ({
    name: nextConnectionName(providerName || provider, existingNames || []),
    apiKey: "",
    defaultModel: "",
    priority: 1,
    proxyPoolId: NONE_PROXY_POOL_VALUE,
    ollamaHostUrl: "",
  }));
  const [azureData, setAzureData] = useState({
    azureEndpoint: "",
    apiVersion: "2024-10-01-preview",
    deployment: "",
    deploymentMode: "fixed",
    deploymentNames: "",
    organization: "",
  });
  const isAzurePool = azureData.deploymentMode === "pool";
  const azurePool = parseAzureDeploymentNames(azureData.deploymentNames);
  const azureIncomplete = isAzure && (!azureData.azureEndpoint.trim() ||
    (isAzurePool ? !azurePool.length : !azureData.deployment.trim()));
  const [cloudflareData, setCloudflareData] = useState({ accountId: "" });
  const [bedrockData, setBedrockData] = useState({
    profile: "",
    region: "",
    accessKeyId: "",
    sessionToken: "",
  });
  const [region, setRegion] = useState(defaultRegion);
  const [validating, setValidating] = useState(false);
  const [validationResult, setValidationResult] = useState(null);
  const [saving, setSaving] = useState(false);
  const [cliDetecting, setCliDetecting] = useState(false);
  const [cliDetectError, setCliDetectError] = useState(null);

  const [mode, setMode] = useState("single");
  const [bulkText, setBulkText] = useState("");
  const [bulkResult, setBulkResult] = useState(null);
  const [error, setError] = useState("");
  const reservedNames = useRef(new Set());
  const revision = useRef(0);
  const [nodeBlocked, setNodeBlocked] = useState(() =>
    isCompatible && (typeof nodeUpdatedAt !== "string" || !nodeUpdatedAt.trim())
  );
  const nodeVersion = isCompatible ? { nodeUpdatedAt } : {};

  const reportFailure = (reason, fallback) => {
    if (reason === NODE_CHANGED) {
      setNodeBlocked(true);
      setValidationResult(null);
    } else if (reason === NAME_CONFLICT) {
      setError(mode === "bulk" ? "Name already in use. Change the name on the first remaining line and retry."
        : usesAwsCredentialForm ? AWS_NAME_CONFLICT : "Connection name already in use. Choose a different name.");
    } else if (reason === UNSUPPORTED_VALIDATION) {
      if (mode === "single") setValidationResult("unverified");
      setError(mode === "bulk"
        ? "Validation is not supported. The remaining connections were not saved."
        : "Validation is not supported. This connection was not saved.");
    } else {
      setError(fallback);
    }
  };

  const validateKey = async (key, providerSpecificData) => {
    if (isXiaomiTokenPlan && (!region || !providerRegions?.some((r) => r.id === region) || providerSpecificData?.region !== region)) {
      return { failure: "FAILED" };
    }
    const res = await fetch("/api/providers/validate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider, ...nodeVersion, apiKey: key, providerSpecificData }),
    });
    const data = await res.json().catch(() => null);
    if (res.status === 400 && data?.error === UNSUPPORTED_VALIDATION) return { failure: UNSUPPORTED_VALIDATION };
    if (!res.ok || typeof data?.valid !== "boolean") return { failure: connectionFailure(res.status, data) };
    if (isXiaomiTokenPlan && (!data.valid || data.error)) return { failure: "FAILED" };
    return data;
  };

  useLayoutEffect(() => {
    setError("");
    setValidationResult(null);
    setValidating(false);
    setSaving(false);
    setCliDetecting(false);
    setCliDetectError(null);
    return () => { revision.current++; };
  }, [formData, azureData, cloudflareData, bedrockData, region, mode, nodeUpdatedAt, existingNames, authType, isCompatible, isAnthropic]);

  const bulkNeedsRefresh = useRef(false);
  const refreshBulk = () => {
    if (!bulkNeedsRefresh.current) return;
    bulkNeedsRefresh.current = false;
    onBulkDone?.();
  };

  const handleClose = () => {
    revision.current++;
    onClose();
    refreshBulk();
  };

  const handleCommandCodeAutoImport = async () => {
    const request = ++revision.current;
    setValidationResult(null);
    setValidating(false);
    setCliDetecting(true);
    setCliDetectError(null);
    try {
      const res = await fetch("/api/oauth/commandcode/auto-import");
      const data = await res.json();
      if (revision.current !== request) return;
      if (data.found && data.apiKey) {
        setFormData((prev) => ({
          ...prev,
          name: prev.name || data.userName || data.keyName || "CommandCode CLI",
          apiKey: data.apiKey,
        }));
      } else {
        setCliDetectError("Could not find Command Code credentials");
      }
    } catch {
      if (revision.current !== request) return;
      setCliDetectError("Failed to auto-import from Command Code CLI");
    } finally {
      if (revision.current === request) setCliDetecting(false);
    }
  };
  const bulkPlaceholder = isCloudflareAi
    ? `name1|sk-key1|acc123456\nname2|sk-key2|def789012\nsk-key-only-auto-named`
    : provider === "qoder" || provider === "qoder-cn"
      ? `name1|pt-xxxxx\nname2|pt-yyyyy\npt-only-auto-named`
      : BULK_PLACEHOLDER;

  const buildProviderSpecificData = () => {
    if (isOllamaLocal && formData.ollamaHostUrl.trim()) {
      return { baseUrl: formData.ollamaHostUrl.trim() };
    }
    if (isAzure) {
      return {
        azureEndpoint: azureData.azureEndpoint.trim(),
        apiVersion: azureData.apiVersion,
        deploymentMode: azureData.deploymentMode,
        ...(isAzurePool ? { enabledModels: azurePool } : { deployment: azureData.deployment.trim() }),
        organization: azureData.organization,
      };
    }
    if (isCloudflareAi) {
      return { accountId: cloudflareData.accountId };
    }
    if (usesAwsCredentialForm) {
      // Only send what the user filled in: an empty `profile` would otherwise select profile
      // mode and shadow static keys, since detectCredentialMode prefers a profile.
      const data = {};
      if (bedrockData.profile.trim()) data.profile = bedrockData.profile.trim();
      if (bedrockData.region.trim()) data.region = bedrockData.region.trim();
      if (bedrockData.accessKeyId.trim()) data.accessKeyId = bedrockData.accessKeyId.trim();
      if (bedrockData.sessionToken.trim()) data.sessionToken = bedrockData.sessionToken.trim();
      return Object.keys(data).length ? data : undefined;
    }
    if (providerRegions && region) {
      return { region };
    }
    return undefined;
  };

  // One place decides whether the credential requirement is met. The button's disabled state and
  // handleSubmit's early return both read it; encoding the rule twice is what let Save look
  // clickable while silently doing nothing for profile-only Bedrock connections.
  const connectionName = usesAwsCredentialForm ? formData.name.trim() : formData.name;
  const apiKey = usesAwsCredentialForm ? formData.apiKey.trim() : formData.apiKey;
  const apiKeySatisfied = () => {
    const psd = buildProviderSpecificData();
    if (apiKeyOptionalWith && psd?.[apiKeyOptionalWith]) return true;
    if (usesAwsCredentialForm) {
      if (!apiKey || !psd?.accessKeyId) return false;
      if (psd.accessKeyId.startsWith("ASIA") && !psd.sessionToken) return false;
      return !psd.sessionToken || /^[!-~]+$/.test(psd.sessionToken);
    }
    return !!apiKey;
  };

  const handleValidate = async (request) => {
    if (nodeBlocked) return;
    // Bedrock probes cannot route through a connection pool yet.
    if (usesAwsCredentialForm && formData.proxyPoolId !== NONE_PROXY_POOL_VALUE) {
      setValidating(false);
      setValidationResult("unverified");
      return false;
    }
    setValidating(true);
    setValidationResult(null);
    setError("");
    let result = "unverified";
    try {
      const data = await validateKey(apiKey, buildProviderSpecificData());
      if (revision.current !== request || !isSessionCurrent()) return;
      if (data.failure) {
        setValidating(false);
        reportFailure(data.failure, VALIDATION_FAILED);
        return;
      }
      if (data.valid) result = "success";
      else if (data.error !== UNSUPPORTED_VALIDATION && !(usesAwsCredentialForm && [
        "Provider test not supported",
        "Provider test not supported for this account",
        "AWS profile/SSO not supported",
      ].includes(data.error))) {
        result = "failed";
      }
    } catch {
      if (revision.current !== request || !isSessionCurrent()) return;
      setValidating(false);
      reportFailure("FAILED", VALIDATION_FAILED);
      return;
    }
    if (revision.current !== request) return;
    setValidating(false);
    setValidationResult(result);
    return result === "success";
  };

  const handleSubmit = async () => {
    if (nodeBlocked || saving || !isSessionCurrent() || !provider || azureIncomplete) return;
    if (!isOllamaLocal && !apiKeySatisfied()) return;
    if (!isOllamaLocal) {
      // Non-ollama providers require a name
      if (!connectionName) return;
    }
    if (isCompatible && !formData.defaultModel.trim()) return;

    const request = ++revision.current;
    const isCurrent = () => revision.current === request && isSessionCurrent();
    setSaving(true);
    try {
      const isValid = await handleValidate(request);
      if (!isCurrent() || isValid === undefined) return;
      if (usesAwsCredentialForm && !formData.proxyPoolId?.trim()) return;
      const providerSpecificData = buildProviderSpecificData();
      const overwriteAwsKeys = usesAwsCredentialForm && isValid === true && !providerSpecificData?.profile &&
        !!apiKey && !!providerSpecificData?.accessKeyId && existingNames?.includes(connectionName);
      if (overwriteAwsKeys) {
        if (!window.confirm(`Replace the AWS credentials for "${connectionName}" with these keys and remove any saved profile?`) || !isCurrent()) return;
        providerSpecificData.profile = "";
      }
      const status = await onSave({
        ...nodeVersion,
        ...(overwriteAwsKeys ? { allowOverwrite: true } : {}),
        name: connectionName || (isOllamaLocal ? "Ollama Local" : ""),
        apiKey,
        defaultModel: isCompatible ? formData.defaultModel.trim() : undefined,
        priority: formData.priority,
        proxyPoolId: formData.proxyPoolId === NONE_PROXY_POOL_VALUE ? null : formData.proxyPoolId,
        testStatus: isValid ? "active" : "unknown",
        providerSpecificData
      }, isCurrent);
      if (isCurrent() && status !== "SAVED") reportFailure(status, SAVE_FAILED);
    } finally {
      if (isCurrent()) setSaving(false);
    }
  };

  const handleBulkSubmit = async () => {
    if (nodeBlocked || saving || !isSessionCurrent()) return;
    const lines = bulkText.split("\n").filter((line) => line.trim());
    const plan = planBulkAdd(lines, [...existingNames, ...reservedNames.current], { isCloudflareAi });
    if (!lines.length || plan.length !== lines.length) {
      setError("Check that each line contains a key before saving.");
      return;
    }
    const request = ++revision.current;
    const isCurrent = () => revision.current === request && isSessionCurrent();
    setSaving(true);
    setError("");
    setBulkResult(null);
    let success = 0;
    let fallback = VALIDATION_FAILED;
    try {
      for (const entry of plan) {
        fallback = VALIDATION_FAILED;
        const providerSpecificData = isXiaomiTokenPlan ? buildProviderSpecificData() : entry.providerSpecificData;
        const data = await validateKey(entry.apiKey, providerSpecificData);
        if (!isCurrent()) return;
        if (data.failure) {
          reportFailure(data.failure, fallback);
          break;
        }
        fallback = SAVE_FAILED;
        const status = await onSave({
          ...nodeVersion,
          apiKey: entry.apiKey,
          name: entry.name,
          priority: 1,
          testStatus: data.valid ? "active" : "unknown",
          providerSpecificData,
        }, isCurrent, true);
        if (!isCurrent()) return;
        if (status !== "SAVED") {
          reportFailure(status, fallback);
          break;
        }
        reservedNames.current.add(entry.name);
        success++;
        bulkNeedsRefresh.current = true;
        setBulkText(lines.slice(success).join("\n"));
      }
    } catch {
      if (isCurrent()) reportFailure("FAILED", fallback);
    } finally {
      if (isCurrent()) {
        setSaving(false);
        setBulkResult({ success, failed: success < plan.length ? 1 : 0 });
        refreshBulk();
      } else if (fallback === SAVE_FAILED || bulkNeedsRefresh.current) {
        // An in-flight save may have committed even if the session discarded its response.
        onBulkDone?.();
      }
    }
  };

  const regionSelector = providerRegions && (
    <Select
      label="Region"
      value={region}
      disabled={saving}
      onChange={(e) => { setRegion(e.target.value); setBulkResult(null); }}
      options={providerRegions.map((r) => ({ value: r.id, label: r.label }))}
    />
  );

  return (
    <Modal isOpen={isOpen} title={`Add ${providerName || provider} ${credentialLabel}`} onClose={handleClose}>
      <div className="flex flex-col gap-4">
        {nodeBlocked && (
          <div role="alert" className="text-sm text-red-700 dark:text-red-400">
            Cannot confirm this provider’s configuration. Copy your draft, then reload and review the provider before adding keys.
          </div>
        )}
        {/* Mode switcher. Hidden for AWS credentials: bulk lines carry only a key, so a
            Bedrock entry would be saved with no access key id or profile and never work. */}
        {!usesAwsCredentialForm && (
          <div className="flex gap-2">
            <Button size="sm" disabled={saving} variant={mode === "single" ? "primary" : "ghost"} onClick={() => { setMode("single"); setBulkResult(null); }}>Single</Button>
            <Button size="sm" disabled={saving} variant={mode === "bulk" ? "primary" : "ghost"} onClick={() => { setMode("bulk"); setBulkResult(null); }}>Bulk Add</Button>
          </div>
        )}

        {mode === "bulk" && (
          <div className="flex flex-col gap-3">
            <p className="text-xs text-text-muted">
              {isCloudflareAi
                ? <>One key per line. Format: <code>name|apiKey|accountId</code> or just <code>apiKey</code> (auto-named by index).</>
                : provider === "qoder" || provider === "qoder-cn"
                  ? <>One PAT per line. Format: <code>name|pt-...</code> or just <code>pt-...</code> (auto-named by index).</>
                  : <>One key per line. Format: <code>name|apiKey</code> or just <code>apiKey</code> (auto-named by index).</>
              }
            </p>
            {isXiaomiTokenPlan && regionSelector}
            <textarea
              className="w-full rounded border border-accent/30 bg-sidebar p-2 text-sm font-mono resize-y min-h-[140px] focus:outline-none focus:ring-1 focus:ring-primary"
              placeholder={bulkPlaceholder}
              disabled={saving}
              value={bulkText}
              onChange={(e) => { setBulkText(e.target.value); setError(""); setBulkResult(null); }}
            />
            {error && <div role="alert" className="text-sm text-red-700 dark:text-red-400">{error}</div>}
            {bulkResult && (
              <div className={`text-sm font-medium ${bulkResult.failed > 0 ? "text-amber-600 dark:text-amber-400" : "text-green-600 dark:text-green-400"}`}>
                ✓ {bulkResult.success} added{bulkResult.failed > 0 ? `, ✗ ${bulkResult.failed} failed` : ""}
              </div>
            )}
            <div className="flex gap-2">
              <Button onClick={handleBulkSubmit} fullWidth disabled={nodeBlocked || saving || !bulkText.trim()}>
                {saving ? "Adding..." : "Add All Keys"}
              </Button>
              <Button onClick={handleClose} variant="ghost" fullWidth>Cancel</Button>
            </div>
          </div>
        )}

        {mode === "single" && (<fieldset disabled={saving} className="flex min-w-0 flex-col gap-4">
        <Input
          label="Name"
          value={formData.name}
          onChange={(e) => setFormData({ ...formData, name: e.target.value })}
          placeholder={isOllamaLocal ? "Ollama Local" : "Production Key"}
        />
        {isOllamaLocal && (
          <div className="flex gap-2">
            <Input
              label="Ollama Host URL"
              value={formData.ollamaHostUrl}
              onChange={(e) => setFormData({ ...formData, ollamaHostUrl: e.target.value })}
              placeholder="http://localhost:11434"
              className="flex-1"
            />
            <div className="pt-7">
              <Button onClick={() => handleValidate(++revision.current)} disabled={validating || saving} variant="secondary">
                {validating ? "Checking..." : "Check"}
              </Button>
            </div>
          </div>
        )}
        {provider === "commandcode" && (
          <div className="flex items-center justify-between p-3 rounded bg-accent/10 border border-accent/20">
            <div>
              <div className="text-xs font-medium text-text-main">Command Code CLI detected?</div>
              <div className="text-xs text-text-muted">Import API key directly from ~/.commandcode/auth.json</div>
              {cliDetectError && <div className="text-xs text-red-700 dark:text-red-400 mt-1">{cliDetectError}</div>}
            </div>
            <Button
              size="sm"
              variant="secondary"
              onClick={handleCommandCodeAutoImport}
              disabled={cliDetecting || saving}
            >
              {cliDetecting ? "Importing..." : "Import from CLI"}
            </Button>
          </div>
        )}
        {!isOllamaLocal && (
          <div className="flex gap-2">
            <Input
              label={credentialLabel}
              type={isCookie ? "text" : "password"}
              value={formData.apiKey}
              onChange={(e) => setFormData({ ...formData, apiKey: e.target.value })}
              placeholder={credentialPlaceholder}
              className="flex-1"
            />
            <div className="pt-7">
              <Button onClick={() => handleValidate(++revision.current)} disabled={nodeBlocked || !apiKeySatisfied() || azureIncomplete || validating || cliDetecting || saving} variant="secondary">
                {validating ? "Checking..." : "Check"}
              </Button>
            </div>
          </div>
        )}
        {isXaiApiKey && (
          <p className="text-xs text-text-muted">
            Use a direct xAI API key from console.x.ai. This is separate from Grok Build OAuth.
          </p>
        )}
        {isCookie && authHint && (
          <p className="text-xs text-text-muted">
            {authHint}
            {website && (
              <>
                {" "}
                <a href={website} target="_blank" rel="noopener noreferrer" className="text-primary underline">
                  Open {website.replace(/^https?:\/\//, "")}
                </a>
              </>
            )}
          </p>
        )}
        {regionSelector}
        {isCompatible && (
          <Input
            label="Default Model"
            value={formData.defaultModel}
            onChange={(e) => setFormData({ ...formData, defaultModel: e.target.value })}
            placeholder={isAnthropic ? "claude-3-5-sonnet-latest" : "gpt-4o-mini"}
          />
        )}
        {isOllamaLocal && (
          <p className="text-xs text-text-muted">
            Leave blank to use <code>http://localhost:11434</code>. For remote Ollama, enter the full host URL (e.g. <code>http://192.168.1.10:11434</code>).
          </p>
        )}
        {validationResult === "unverified" && <Badge variant="neutral">Unverified</Badge>}
        {validationResult === "success" && <Badge variant="success">Valid</Badge>}
        {validationResult === "failed" && <Badge variant="error">{usesAwsCredentialForm ? "Validation failed" : "Invalid"}</Badge>}
        {error && (
          <p className="text-xs text-red-500 break-words">
            {error}
          </p>
        )}
        {isCompatible && (
          <p className="text-xs text-text-muted">
            Enter the model ID exactly as your compatible endpoint expects it. This model will be saved as the connection default.
          </p>
        )}
        {isCloudflareAi && (
          <div className="bg-sidebar/50 p-4 rounded-lg border border-accent/20">
            <h3 className="font-semibold mb-3 text-sm">Cloudflare Workers AI</h3>
            <Input
              label="Account ID"
              value={cloudflareData.accountId}
              onChange={(e) => setCloudflareData({ ...cloudflareData, accountId: e.target.value })}
              placeholder="abc123def456..."
            />
            <p className="text-xs text-text-muted mt-2">
              Find your Account ID in the right sidebar of <a href="https://dash.cloudflare.com" target="_blank" rel="noopener noreferrer" className="text-primary underline">dash.cloudflare.com</a>
            </p>
          </div>
        )}
        {usesAwsCredentialForm && (
          <div className="bg-sidebar/50 p-4 rounded-lg border border-accent/20">
            <h3 className="font-semibold mb-3 text-sm">AWS Bedrock Credentials</h3>
            <div className="flex flex-col gap-3">
              <Input
                label="AWS Profile"
                value={bedrockData.profile}
                onChange={(e) => setBedrockData({ ...bedrockData, profile: e.target.value })}
                placeholder="my-sso-profile"
              />
              <Input
                label="Region"
                value={bedrockData.region}
                onChange={(e) => setBedrockData({ ...bedrockData, region: e.target.value })}
                placeholder="us-east-1"
              />
            </div>
            <p className="text-xs text-text-muted mt-2">
              You can save a profile without an API key. Automatic SSO refresh is not supported.
            </p>
            <div className="flex flex-col gap-3 mt-4">
              <Input
                label="Access Key ID"
                type="password"
                value={bedrockData.accessKeyId}
                onChange={(e) => setBedrockData({ ...bedrockData, accessKeyId: e.target.value })}
                placeholder="AKIA..."
              />
              <Input
                label="Session Token (required for temporary ASIA… keys)"
                type="password"
                value={bedrockData.sessionToken}
                onChange={(e) => setBedrockData({ ...bedrockData, sessionToken: e.target.value })}
                placeholder="FwoGZXIvYXdz..."
              />
            </div>
            <p className="text-xs text-text-muted mt-2">
              For static or temporary keys: put the AWS <strong>secret</strong> access key in the API Key
              field above and the access key id here. A profile, if set, takes precedence.
            </p>
          </div>
        )}
        {isAzure && (
          <div className="bg-sidebar/50 p-4 rounded-lg border border-accent/20">
            <h3 className="font-semibold mb-3 text-sm">Azure OpenAI Configuration</h3>
            <div className="flex flex-col gap-3">
              <Input
                label="Azure Endpoint"
                value={azureData.azureEndpoint}
                onChange={(e) => setAzureData({ ...azureData, azureEndpoint: e.target.value })}
                placeholder="https://your-resource.openai.azure.com"
              />
              {!isAzurePool && (
                <Input
                  label="Deployment Name"
                  value={azureData.deployment}
                  onChange={(e) => setAzureData({ ...azureData, deployment: e.target.value })}
                  placeholder="gpt-4"
                />
              )}
              <Input
                label="API Version"
                value={azureData.apiVersion}
                onChange={(e) => setAzureData({ ...azureData, apiVersion: e.target.value })}
                placeholder="2024-10-01-preview"
              />
              <AzureDeploymentPoolFields data={azureData} onChange={setAzureData} />
              <Input
                label="Organization (optional)"
                value={azureData.organization}
                onChange={(e) => setAzureData({ ...azureData, organization: e.target.value })}
                placeholder="Organization ID"
              />
            </div>
          </div>
        )}

        <Input
          label="Priority"
          type="number"
          value={formData.priority}
          onChange={(e) => setFormData({ ...formData, priority: Number.parseInt(e.target.value) || 1 })}
        />

        <Select
          label="Proxy Pool"
          value={formData.proxyPoolId}
          onChange={(e) => setFormData({ ...formData, proxyPoolId: e.target.value })}
          options={[
            { value: NONE_PROXY_POOL_VALUE, label: "None" },
            ...(proxyPools || []).map((pool) => ({ value: pool.id, label: pool.name })),
          ]}
          placeholder="None"
        />

        {(proxyPools || []).length === 0 && (
          <p className="text-xs text-text-muted">
            No active proxy pools available. Create one in Proxy Pools page first.
          </p>
        )}

        <p className="text-xs text-text-muted">
          Legacy manual proxy fields are still accepted by API for backward compatibility.
        </p>

        <div className="flex gap-2">
          <Button onClick={handleSubmit} fullWidth disabled={nodeBlocked || saving || cliDetecting || (!isOllamaLocal && (!connectionName || !apiKeySatisfied())) || (isCompatible && !formData.defaultModel.trim()) || azureIncomplete || (isCloudflareAi && !cloudflareData.accountId)}>
            {saving ? "Saving..." : "Save"}
          </Button>
        </div>
        </fieldset>)}
        {mode === "single" && <Button onClick={handleClose} variant="ghost" fullWidth>Cancel</Button>}
      </div>
    </Modal>
  );
}

AddApiKeyModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  provider: PropTypes.string,
  providerName: PropTypes.string,
  isCompatible: PropTypes.bool,
  nodeUpdatedAt: PropTypes.string,
  isAnthropic: PropTypes.bool,
  authType: PropTypes.string,
  authHint: PropTypes.string,
  website: PropTypes.string,
  proxyPools: PropTypes.arrayOf(PropTypes.shape({
    id: PropTypes.string,
    name: PropTypes.string,
  })),
  isSessionCurrent: PropTypes.func.isRequired,
  existingNames: PropTypes.arrayOf(PropTypes.string),
  onSave: PropTypes.func.isRequired,
  onBulkDone: PropTypes.func,
  onClose: PropTypes.func.isRequired,
};
