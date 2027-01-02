"use client";

import { useState, useEffect, useLayoutEffect, useRef } from "react";
import PropTypes from "prop-types";
import Modal from "@/shared/components/Modal";
import Input from "@/shared/components/Input";
import Button from "@/shared/components/Button";
import Badge from "@/shared/components/Badge";
import { isOpenAICompatibleProvider, isAnthropicCompatibleProvider, AI_PROVIDERS } from "@/shared/constants/providers";
import Select from "@/shared/components/Select";
import AzureDeploymentPoolFields from "@/shared/components/AzureDeploymentPoolFields";
import { getAzureDeploymentPool, parseAzureDeploymentNames } from "@/catalog.js";

const UNSUPPORTED_VALIDATION = "Provider validation not supported";

export default function EditConnectionModal(props) {
  if (!props.isOpen || !props.connection) return null;
  return <ConnectionEditor key={props.connection.id} {...props} />;
}

function ConnectionEditor({ isOpen, connection: initialConnection, onSave, onClose, onReconnect }) {
  const [connection] = useState(initialConnection);
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  const [formData, setFormData] = useState({
    name: "",
    priority: 1,
    apiKey: "",
  });
  const [azureData, setAzureData] = useState({
    azureEndpoint: undefined,
    apiVersion: "2024-10-01-preview",
    deployment: "",
    deploymentMode: "fixed",
    deploymentNames: "",
    organization: "",
  });
  const azurePool = parseAzureDeploymentNames(azureData.deploymentNames);
  const [cloudflareData, setCloudflareData] = useState({ accountId: "" });
  const [awsData, setAwsData] = useState({ profile: "", region: "", accessKeyId: "", sessionToken: "" });
  const [clearAwsSessionToken, setClearAwsSessionToken] = useState(false);
  const [region, setRegion] = useState("");
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState(null);
  const [validating, setValidating] = useState(false);
  const [validationResult, setValidationResult] = useState(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");

  const validationRevision = useRef(0);
  useLayoutEffect(() => {
    validationRevision.current += 1;
    setValidating(false);
    setValidationResult(null);
    setSaveError("");
  }, [formData.apiKey, azureData, cloudflareData, awsData, clearAwsSessionToken, region, connection, isOpen]);

  useEffect(() => {
    if (connection) {
      setFormData({
        name: connection.name || "",
        priority: connection.priority || 1,
        apiKey: "",
      });
      if (connection.provider === "azure") {
        const psd = connection.providerSpecificData || {};
        // Keep hidden endpoints undefined until the user edits the field.
        setAzureData({
          azureEndpoint: psd.azureEndpoint?.trim() || undefined,
          apiVersion: psd.apiVersion || "2024-10-01-preview",
          deployment: psd.deployment || "",
          deploymentMode: psd.deploymentMode === "pool" ? "pool" : "fixed",
          deploymentNames: getAzureDeploymentPool(psd).join(", "),
          organization: psd.organization || "",
        });
      }
      if (connection.provider === "cloudflare-ai" && connection.providerSpecificData) {
        setCloudflareData({ accountId: connection.providerSpecificData.accountId || "" });
      }
      if (AI_PROVIDERS?.[connection.provider]?.credentialForm === "aws") {
        const psd = connection.providerSpecificData || {};
        setAwsData({
          profile: psd.profile || "",
          region: psd.region || "",
          accessKeyId: "",
          sessionToken: "",
        });
        setClearAwsSessionToken(false);
      }
      // Load region for providers that support it (e.g. xiaomi-tokenplan)
      const providerCfg = AI_PROVIDERS?.[connection.provider];
      if (providerCfg?.regions) {
        const savedRegion = connection.providerSpecificData?.region || providerCfg.defaultRegion || providerCfg.regions[0]?.id || "";
        setRegion(savedRegion);
      }
      setTestResult(null);
      setValidationResult(null);
    }
  }, [connection, isOpen]);

  const isOAuth = connection?.authType === "oauth";
  const isAzure = connection?.provider === "azure";
  const azureEndpointCleared = isAzure && !!connection.providerSpecificData?.azureEndpoint?.trim() && !azureData.azureEndpoint;
  const isCloudflareAi = connection?.provider === "cloudflare-ai";
  const usesAwsCredentialForm = AI_PROVIDERS?.[connection?.provider]?.credentialForm === "aws";
  const awsSnapshot = usesAwsCredentialForm ? initialConnection : null;
  const savedTestRevision = useRef(0);
  useLayoutEffect(() => {
    if (!awsSnapshot) return;
    savedTestRevision.current += 1;
    setTestResult(null);
    setValidationResult(null);
    setSaveError("");
  }, [awsSnapshot, awsSnapshot?.providerSpecificData?.connectionProxyEnabled, awsSnapshot?.providerSpecificData?.proxyPoolId, awsData, clearAwsSessionToken, formData.apiKey]);
  const apiKey = isAzure || usesAwsCredentialForm ? formData.apiKey.trim() : formData.apiKey;
  const needsAzureEndpoint = isAzure && !isOAuth && !!apiKey && !azureData.azureEndpoint?.trim();
  const hasAwsProfile = usesAwsCredentialForm && !!awsData.profile.trim();
  const switchingAwsToKeys = usesAwsCredentialForm && !!connection.providerSpecificData?.profile?.trim() && !hasAwsProfile;
  const awsKeyId = usesAwsCredentialForm ? awsData.accessKeyId.trim() : "";
  const replacingAwsKeys = switchingAwsToKeys || !!awsKeyId;
  const needsAwsToken = awsKeyId.startsWith("ASIA");
  const awsSaveBlocked = (hasAwsProfile && !!apiKey)
    || (replacingAwsKeys && (hasAwsProfile || !awsKeyId || !apiKey || isOAuth))
    || (needsAwsToken && (clearAwsSessionToken || !awsData.sessionToken.trim()));
  const canValidate = (hasAwsProfile ? !apiKey : !!apiKey) && !needsAzureEndpoint;
  const isCompatible = connection
    ? (isOpenAICompatibleProvider(connection.provider) || isAnthropicCompatibleProvider(connection.provider))
    : false;
  const providerRegions = connection ? (AI_PROVIDERS?.[connection.provider]?.regions || null) : null;

  // Build providerSpecificData for region-aware providers
  const buildRegionSpecificData = () => {
    if (providerRegions && region) return { ...((connection?.providerSpecificData) || {}), region };
    return undefined;
  };

  const buildAwsSpecificData = () => ({
    profile: awsData.profile.trim(),
    region: awsData.region.trim(),
    accessKeyId: awsKeyId || undefined,
    sessionToken: clearAwsSessionToken ? null : (awsData.sessionToken.trim() || undefined),
  });

  const handleTest = async () => {
    if (!connection?.provider) return;
    const revision = ++savedTestRevision.current;
    setTesting(true);
    setTestResult(null);
    try {
      const res = await fetch(`/api/providers/${connection.id}/test`, { method: "POST" });
      const data = await res.json();
      if (revision !== savedTestRevision.current) return;
      const unsupported = res.ok && data?.valid === false && [
        UNSUPPORTED_VALIDATION,
        "Provider test not supported",
        "Provider test not supported for this account",
        "AWS profile/SSO not supported",
      ].includes(data.error);
      if (unsupported) setTestResult("unverified");
      else setTestResult(res.ok && data?.valid === true ? "success" : "failed");
    } catch {
      if (revision === savedTestRevision.current) setTestResult("failed");
    } finally {
      setTesting(false);
    }
  };

  const buildAzureSpecificData = () => ({
    azureEndpoint: azureData.azureEndpoint?.trim() || undefined,
    apiVersion: azureData.apiVersion,
    deployment: azureData.deployment,
    deploymentMode: azureData.deploymentMode,
    ...(azureData.deploymentMode === "pool" ? { enabledModels: azurePool } :
      connection.providerSpecificData?.deploymentMode === "pool" ? { enabledModels: [] } : {}),
    organization: azureData.organization,
  });

  const handleValidate = async () => {
    if (!connection?.provider || !canValidate) return false;
    // Draft validation cannot resolve the saved connection's hidden proxy policy.
    if (usesAwsCredentialForm) {
      setValidationResult("unverified");
      return false;
    }
    const revision = ++validationRevision.current;
    setValidating(true);
    setValidationResult(null);
    let result = "failed";
    try {
      const res = await fetch("/api/providers/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: connection.provider,
          apiKey,
          ...(isAzure ? { providerSpecificData: buildAzureSpecificData() } : {}),
          ...(isCloudflareAi ? { providerSpecificData: cloudflareData } : {}),
          ...(providerRegions ? { providerSpecificData: buildRegionSpecificData() } : {}),
        }),
      });
      const data = await res.json();
      if (res.ok && data?.valid === true) result = "success";
      else if (data?.error === UNSUPPORTED_VALIDATION && (res.status === 400 || (res.status === 200 && data.valid === false))) {
        result = "unverified";
      }
    } catch {
      result = "failed";
    }
    // A superseded check must not update the UI or authorize a pending save.
    if (!active.current || revision !== validationRevision.current) return null;
    setValidating(false);
    setValidationResult(result);
    return result === "success";
  };

  const handleSubmit = async () => {
    if (!connection || saving || validating || awsSaveBlocked || azureEndpointCleared || needsAzureEndpoint) return;
    setSaveError("");
    setSaving(true);
    try {
      const updates = {
        name: formData.name,
        priority: formData.priority,
      };
      if (!isOAuth && apiKey && usesAwsCredentialForm) {
        updates.apiKey = apiKey;
      } else if (!isOAuth && apiKey) {
        const isValid = (!isAzure && validationResult === "success") || await handleValidate();
        if (isValid === null) return;
        if (isAzure && !isValid) {
          setSaveError("Could not verify the Azure API key. No changes were saved.");
          return;
        }
        updates.apiKey = apiKey;
        if (isValid) {
          updates.testStatus = "active";
          updates.lastError = null;
          updates.lastErrorAt = null;
        }
      }

      if (isAzure) {
        updates.providerSpecificData = buildAzureSpecificData();
      }
      if (isCloudflareAi) {
        updates.providerSpecificData = { accountId: cloudflareData.accountId };
      }
      if (usesAwsCredentialForm) {
        updates.providerSpecificData = buildAwsSpecificData();
      }
      // Persist updated region for region-aware providers
      if (providerRegions && region) {
        updates.providerSpecificData = buildRegionSpecificData();
      }

      if (!active.current) return;
      await onSave(updates);
      if (active.current) onClose();
    } catch {
      setSaveError("Could not save the connection. Check your settings and try again.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal isOpen={isOpen} title="Edit Connection" onClose={saving ? undefined : onClose}>
      <div className="flex flex-col gap-4" inert={saving}>
        <Input
          label="Name"
          value={formData.name}
          onChange={(e) => setFormData({ ...formData, name: e.target.value })}
          placeholder={isOAuth ? "Account name" : "Production Key"}
        />
        {isOAuth && connection.email && (
          <div className="bg-sidebar/50 p-3 rounded-lg">
            <p className="text-sm text-text-muted mb-1">Email</p>
            <p className="font-medium">{connection.email}</p>
          </div>
        )}
        <Input
          label="Priority"
          type="number"
          value={formData.priority}
          onChange={(e) => setFormData({ ...formData, priority: Number.parseInt(e.target.value, 10) || 1 })}
        />

        {!isOAuth && (
          <>
            <div className="flex gap-2">
              <Input
                label="API Key"
                type="password"
                value={formData.apiKey}
                onChange={(e) => setFormData({ ...formData, apiKey: e.target.value })}
                placeholder="Enter new API key"
                hint={replacingAwsKeys ? "Enter the AWS Secret Access Key that matches the new Access Key ID." : usesAwsCredentialForm ? "Leave blank to keep the saved key. To replace it, clear AWS Profile, save, then test the saved connection." : "Leave blank to keep the current API key."}
                className="flex-1"
              />
              <div className="pt-6">
                <Button onClick={handleValidate} disabled={!canValidate || validating || saving} variant="secondary">
                  {validating ? "Checking..." : "Check"}
                </Button>
              </div>
            </div>
            {(validationResult === "unverified" || (usesAwsCredentialForm && !!apiKey)) && (
              <div role="status" className="text-sm text-text-muted">
                <Badge variant="neutral">Unverified</Badge>
                {usesAwsCredentialForm && " Cannot confirm the connection’s proxy settings for draft AWS credentials. No check was sent."}
              </div>
            )}
            {validationResult === "success" && <Badge variant="success">Valid</Badge>}
            {validationResult === "failed" && <Badge variant="error">Invalid</Badge>}
          </>
        )}

        {isAzure && (
          <div className="bg-sidebar/50 p-4 rounded-lg border border-accent/20">
            <h3 className="font-semibold mb-3 text-sm">Azure OpenAI Configuration</h3>
            <div className="flex flex-col gap-3">
              <Input
                label="Azure Endpoint"
                value={azureData.azureEndpoint ?? ""}
                onChange={(e) => {
                  const value = e.target.value;
                  setAzureData({ ...azureData, azureEndpoint: value.trim() ? value : undefined });
                }}
                placeholder="https://your-resource.openai.azure.com"
                hint={needsAzureEndpoint ? "Enter the Azure endpoint to verify the new API key." : azureEndpointCleared ? "The Azure endpoint cannot be removed. Restore it or enter a new URL." : "Leave a hidden endpoint blank to keep it. Enter a new URL to replace it."}
              />
              <Input
                label="Deployment Name"
                value={azureData.deployment}
                onChange={(e) => setAzureData({ ...azureData, deployment: e.target.value })}
                placeholder="gpt-4"
                hint="The deployment name in your Azure resource"
              />
              <Input
                label="API Version"
                value={azureData.apiVersion}
                onChange={(e) => setAzureData({ ...azureData, apiVersion: e.target.value })}
                placeholder="2024-10-01-preview"
                hint="Azure OpenAI API version to use"
              />
              <AzureDeploymentPoolFields data={azureData} onChange={setAzureData} />
              <Input
                label="Organization"
                value={azureData.organization}
                onChange={(e) => setAzureData({ ...azureData, organization: e.target.value })}
                placeholder="Organization ID"
                hint="Required for billing"
              />
            </div>
          </div>
        )}

        {usesAwsCredentialForm && (
          <div className="bg-sidebar/50 p-4 rounded-lg border border-accent/20">
            <h3 className="font-semibold mb-3 text-sm">AWS Bedrock Credentials</h3>
            <div className="flex flex-col gap-3">
              <Input
                label="AWS Profile (SSO)"
                value={awsData.profile}
                onChange={(e) => setAwsData({ ...awsData, profile: e.target.value })}
                placeholder="my-sso-profile"
                hint="You can save a profile as unverified. Automatic sign-in and credential refresh are not supported. To switch to keys, clear this field and enter a new Access Key ID and Secret Access Key (API Key above). ASIA keys also require a session token."
              />
              <Input
                label="Region"
                value={awsData.region}
                onChange={(e) => setAwsData({ ...awsData, region: e.target.value })}
                placeholder="us-east-1"
              />
              <Input
                label="Access Key ID"
                type="password"
                autoComplete="new-password"
                hint={hasAwsProfile ? "Clear AWS Profile before entering keys." : switchingAwsToKeys ? "Enter the new Access Key ID that matches the secret above." : "Leave blank to keep the saved ID. A new ID requires its matching Secret Access Key in API Key above."}
                value={awsData.accessKeyId}
                onChange={(e) => {
                  const accessKeyId = e.target.value;
                  setAwsData({
                    ...awsData,
                    accessKeyId,
                    sessionToken: accessKeyId.trim().startsWith("AKIA") ? "" : awsData.sessionToken,
                  });
                }}
                placeholder="AKIA... or ASIA..."
              />
              <Input
                label="Session Token (only for temporary ASIA… keys)"
                type="password"
                value={awsData.sessionToken}
                onChange={(e) => setAwsData({ ...awsData, sessionToken: e.target.value })}
                placeholder="FwoGZXIvYXdz..."
                hint={needsAwsToken
                  ? (clearAwsSessionToken ? "Uncheck Remove saved session token and enter the required session token." : "Enter the session token for this temporary key.")
                  : replacingAwsKeys
                    ? "Replacing the key pair removes the saved token. Leave blank for long-term keys."
                    : "Leave blank to keep the saved token, enter a replacement, or select Remove to delete it. ASIA keys require a token."}
                disabled={clearAwsSessionToken || awsKeyId.startsWith("AKIA")}
              />
              <label className="flex items-center gap-2 text-sm text-text-muted">
                <input
                  type="checkbox"
                  checked={clearAwsSessionToken}
                  onChange={(e) => setClearAwsSessionToken(e.target.checked)}
                />
                Remove saved session token
              </label>
            </div>
          </div>
        )}

        {providerRegions && (
          <Select
            label="Region"
            value={region}
            onChange={(e) => setRegion(e.target.value)}
            options={providerRegions.map((r) => ({ value: r.id, label: r.label }))}
          />
        )}

        {!isCompatible && !isAzure && !isCloudflareAi && (
          <div className="flex items-center gap-3">
            <Button onClick={handleTest} variant="secondary" disabled={testing}>
              {testing ? "Testing..." : usesAwsCredentialForm ? "Test Saved Connection" : "Test Connection"}
            </Button>
            {isOAuth && onReconnect && (
              <Button onClick={() => onReconnect(connection)} variant="secondary" icon="sync" disabled={saving}>
                Reconnect
              </Button>
            )}
            {testResult === "unverified" && <Badge variant="neutral">Unverified</Badge>}
            {testResult && testResult !== "unverified" && (
              <Badge variant={testResult === "success" ? "success" : "error"}>
                {testResult === "success" ? "Valid" : "Failed"}
              </Badge>
            )}
          </div>
        )}

        {saveError && <p role="alert" className="text-sm text-red-500">{saveError}</p>}
        <div className="flex gap-2">
          <Button onClick={handleSubmit} fullWidth disabled={saving || validating || awsSaveBlocked || needsAzureEndpoint || azureEndpointCleared || (isAzure && azureData.deploymentMode === "pool" && !azurePool.length)}>{saving ? "Saving..." : "Save"}</Button>
          <Button onClick={onClose} disabled={saving} variant="ghost" fullWidth>Cancel</Button>
        </div>
      </div>
    </Modal>
  );
}

EditConnectionModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  connection: PropTypes.shape({
    id: PropTypes.string,
    name: PropTypes.string,
    email: PropTypes.string,
    priority: PropTypes.number,
    authType: PropTypes.string,
    provider: PropTypes.string,
    providerSpecificData: PropTypes.object,
  }),
  proxyPools: PropTypes.arrayOf(PropTypes.shape({
    id: PropTypes.string,
    name: PropTypes.string,
  })),
  onSave: PropTypes.func.isRequired,
  onClose: PropTypes.func.isRequired,
  /** Re-runs the provider's OAuth login and refreshes this connection's tokens in place */
  onReconnect: PropTypes.func,
};
