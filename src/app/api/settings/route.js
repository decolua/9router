import { NextResponse } from "next/server";
import { getSettings, updateSettings } from "@/lib/localDb";
import { approvedHeadroomUrl, assertPasswordUnchanged, configuredHeadroomUrl, PasswordChangedError, withoutPasswordInputs } from "@/lib/db/repos/settingsRepo.js";
import { getDashboardAuthSession, isPasswordSession, setDashboardAuthCookie } from "@/lib/auth/dashboardSession";
import { isLocalDashboardRequest, requireDashboardApiAccess } from "@/dashboardGuard";
import { OidcConfigError, prepareOidcUpdate } from "@/lib/auth/oidc";
import { applyOutboundProxyEnv } from "@/lib/network/outboundProxy";
import { resetComboRotation } from "open-sse/services/combo.js";
import bcrypt from "bcryptjs";

export const dynamic = "force-dynamic";
export const revalidate = 0;

const SETTINGS_RESPONSE_HEADERS = {
  "Cache-Control": "no-store"
};

// Secrets must never be mass-assigned from request body (CWE-915)
const PROTECTED_SETTING_KEYS = ["password", "mitmSudoEncrypted"];

function publicSettings(settings) {
  const { password, oidcClientSecret, ...safeSettings } = withoutPasswordInputs(settings);
  safeSettings.oidcConfigured = !!(safeSettings.oidcIssuerUrl && safeSettings.oidcClientId && oidcClientSecret);
  safeSettings.headroomUrl = configuredHeadroomUrl(safeSettings.headroomUrl);
  return safeSettings;
}

export async function GET(request) {
  try {
    const denied = await requireDashboardApiAccess(request, SETTINGS_RESPONSE_HEADERS);
    if (denied) return denied;
    const settings = await getSettings();

    const enableRequestLogs = process.env.ENABLE_REQUEST_LOGS === "true";
    const enableTranslator = process.env.ENABLE_TRANSLATOR === "true";
    
    return NextResponse.json({ 
      ...publicSettings(settings),
      enableRequestLogs,
      enableTranslator,
      hasPassword: !!settings.password
    }, { headers: SETTINGS_RESPONSE_HEADERS });
  } catch {
    console.error("Error getting settings");
    return NextResponse.json({ error: "Error getting settings" }, { status: 500, headers: SETTINGS_RESPONSE_HEADERS });
  }
}

const MAX_PROMPT_CONFIG_BYTES = 1024 * 1024;

function validatePromptConfig(config) {
  if (!Array.isArray(config?.presets) || typeof config.active !== "string") return "Invalid prompt presets";
  if (Buffer.byteLength(JSON.stringify(config)) > MAX_PROMPT_CONFIG_BYTES) return "Prompt presets exceed 1 MB";

  const names = new Set();
  const hasText = value => typeof value === "string" && value.trim();
  for (const preset of config.presets) {
    if (!hasText(preset?.name) || preset.name !== preset.name.trim()) return "Enter a preset name";
    const key = preset.name.toLowerCase();
    if (names.has(key)) return "Preset names must be unique";
    names.add(key);
    if (typeof preset.system !== "string" || !Array.isArray(preset.pairs)) return "Invalid prompt preset";
    if (preset.pairs.some(pair => !hasText(pair?.user) || !hasText(pair?.assistant))) {
      return "Complete both messages in each pair";
    }
  }
  if (config.presets.length ? !config.presets.some(p => p.name === config.active) : config.active !== "") {
    return "Invalid active preset";
  }
  return null;
}

export async function PATCH(request) {
  try {
    const denied = await requireDashboardApiAccess(request, SETTINGS_RESPONSE_HEADERS);
    if (denied) return denied;
    const input = await request.json().catch(() => null);
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return NextResponse.json({ error: "Invalid settings" }, { status: 400, headers: SETTINGS_RESPONSE_HEADERS });
    }
    const { currentPassword, newPassword, ...body } = input;
    if ((currentPassword != null && typeof currentPassword !== "string") ||
        (newPassword != null && typeof newPassword !== "string")) {
      return NextResponse.json({ error: "Invalid password fields" }, { status: 400, headers: SETTINGS_RESPONSE_HEADERS });
    }
    if (Object.hasOwn(body, "headroomUrl")) {
      const url = configuredHeadroomUrl(body.headroomUrl);
      if (!url) {
        return NextResponse.json({ error: "Use an HTTP(S) Headroom URL without credentials, query or fragment." }, { status: 400, headers: SETTINGS_RESPONSE_HEADERS });
      }
      if (!await approvedHeadroomUrl(url) && !isLocalDashboardRequest(request)) {
        return NextResponse.json({ error: "Approve this URL on the 9Router host or set HEADROOM_URL on the server." }, { status: 403, headers: SETTINGS_RESPONSE_HEADERS });
      }
      body.headroomUrl = url;
    }
    if (body.customPromptConfig !== undefined) {
      const error = validatePromptConfig(body.customPromptConfig);
      if (error) return NextResponse.json({ error }, { status: 400 });
      const { active, presets } = body.customPromptConfig;
      body.customPromptConfig = {
        active,
        presets: presets.map(({ name, system, pairs }) => ({
          name, system, pairs: pairs.map(({ user, assistant }) => ({ user, assistant })),
        })),
      };
    }
    if ((body.customPromptEnabled !== undefined && typeof body.customPromptEnabled !== "boolean") ||
        (body.customPrompt !== undefined && typeof body.customPrompt !== "string")) {
      return NextResponse.json({ error: "Invalid custom prompt settings" }, { status: 400 });
    }

    // Strip protected secrets before any internal handling sets them
    for (const key of PROTECTED_SETTING_KEYS) delete body[key];

    let currentHash;
    let renewSession = false;
    if (newPassword) {
      const settings = await getSettings();
      currentHash = settings.password ?? null;
      renewSession = isPasswordSession(await getDashboardAuthSession(request.cookies?.get("auth_token")?.value));

      // Verify current password if it exists
      if (currentHash) {
        if (!currentPassword) {
          return NextResponse.json({ error: "Current password required" }, { status: 400 });
        }
        const isValid = await bcrypt.compare(currentPassword, currentHash);
        if (!isValid) {
          return NextResponse.json({ error: "Invalid current password" }, { status: 401 });
        }
      } else {
        // First time setting password, no current password needed
        // Allow empty currentPassword or default "123456"
        if (currentPassword && currentPassword !== "123456") {
           return NextResponse.json({ error: "Invalid current password" }, { status: 401 });
        }
      }

      const salt = await bcrypt.genSalt(10);
      body.password = await bcrypt.hash(newPassword, salt);
    }

    const validateOidc = await prepareOidcUpdate(body);
    const settings = await updateSettings(body, (current, next) => {
      if (newPassword) assertPasswordUnchanged(current, currentHash);
      validateOidc?.(current, next);
    });

    // Apply outbound proxy settings immediately (no restart required)
    if (
      Object.prototype.hasOwnProperty.call(body, "outboundProxyEnabled") ||
      Object.prototype.hasOwnProperty.call(body, "outboundProxyUrl") ||
      Object.prototype.hasOwnProperty.call(body, "outboundNoProxy")
    ) {
      applyOutboundProxyEnv(settings);
    }

    // Invalidate combo rotation state when strategy settings change
    if (
      Object.prototype.hasOwnProperty.call(body, "comboStrategy") ||
      Object.prototype.hasOwnProperty.call(body, "comboStickyRoundRobinLimit") ||
      Object.prototype.hasOwnProperty.call(body, "comboStrategies")
    ) {
      resetComboRotation();
    }

    if (
      Object.prototype.hasOwnProperty.call(body, "claudeAutoPing") ||
      Object.prototype.hasOwnProperty.call(body, "codexAutoPing")
    ) {
      // Keep the scheduler absent when no account opted in; load its provider graph only on demand.
      import("@/shared/services/quotaAutoPing")
        .then(({ configureQuotaAutoPing }) => {
          configureQuotaAutoPing(settings);
        })
        .catch((error) => console.warn("[AutoPing] settings update failed:", error.message));
    }

    const response = NextResponse.json(publicSettings(settings), { headers: SETTINGS_RESPONSE_HEADERS });
    if (renewSession) await setDashboardAuthCookie(response.cookies, request, {}, body.password);
    return response;
  } catch (error) {
    if (error instanceof PasswordChangedError) {
      return NextResponse.json({ error: error.message }, { status: 409, headers: SETTINGS_RESPONSE_HEADERS });
    }
    if (error instanceof OidcConfigError) {
      return NextResponse.json({ error: error.message }, { status: 400, headers: SETTINGS_RESPONSE_HEADERS });
    }
    console.error("Error updating settings");
    return NextResponse.json({ error: "Error updating settings" }, { status: 500, headers: SETTINGS_RESPONSE_HEADERS });
  }
}
