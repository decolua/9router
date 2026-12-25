import crypto from "crypto";
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";
import {
  getProvider,
  getProviderNames,
  generateAuthData,
  exchangeTokens,
  requestDeviceCode,
  pollForToken
} from "@/lib/oauth/providers";
import { createProviderConnection, getProviderConnectionById } from "@/models";
import { updateProviderConnection } from "@/lib/db/repos/connectionsRepo.js";

// Reconnect: carry the target connection id from /authorize (state) to /exchange
// so fresh tokens overwrite the existing row instead of creating a duplicate.
const RECONNECT_MAP = globalThis.__oauthReconnectMap || (globalThis.__oauthReconnectMap = new Map());
function rememberReconnect(state, id) {
  if (!state || !id) return;
  for (const [k, v] of RECONNECT_MAP) if (v.ts < Date.now() - 30 * 60 * 1000) RECONNECT_MAP.delete(k);
  RECONNECT_MAP.set(state, { id, ts: Date.now() });
}
function takeReconnectId(state) {
  if (!state) return null;
  const hit = RECONNECT_MAP.get(state);
  RECONNECT_MAP.delete(state);
  return hit?.id || null;
}
async function saveOAuthConnection(payload, reconnectId) {
  if (!reconnectId) return createProviderConnection(payload);
  const existing = await getProviderConnectionById(reconnectId);
  if (!existing) throw new Error("Connection to reconnect was not found");
  const patch = { ...payload, testStatus: "active" };
  for (const k of Object.keys(patch)) if (patch[k] === undefined) delete patch[k];
  if (patch.providerSpecificData && existing.providerSpecificData) {
    patch.providerSpecificData = { ...existing.providerSpecificData, ...patch.providerSpecificData };
  }
  return updateProviderConnection(reconnectId, patch);
}
import { getProviderConnections } from "@/lib/localDb";
import { requestLease, requestStatus, resolveLeaseEndpoint, resolveMcodeDataDir, AuthLeaseError } from "open-sse/services/minimaxCodeLease.js";
import { readDesktopPassToken } from "open-sse/shared/mimoAccount.js";
import {
  startCodexProxy,
  stopCodexProxy,
  registerCodexSession,
  getCodexSessionStatus,
  clearCodexSession,
  startXaiProxy,
  stopXaiProxy,
  registerXaiSession,
  getXaiSessionStatus,
  clearXaiSession,
  startTraeProxy,
  stopTraeProxy,
  registerTraeSession,
  getTraeSessionStatus,
  clearTraeSession,
  startWindsurfProxy,
  stopWindsurfProxy,
  registerWindsurfSession,
  getWindsurfSessionStatus,
  clearWindsurfSession,
  startZedProxy,
  stopZedProxy,
  registerZedSession,
  getZedSessionStatus,
  clearZedSession,
  startXiaomiMimoProxy,
  stopXiaomiMimoProxy,
  registerXiaomiMimoSession,
  getXiaomiMimoSessionStatus,
  clearXiaomiMimoSession,
  startAwsQuickProxy,
  stopAwsQuickProxy,
  registerAwsQuickSession,
  resolveAwsQuickAuthorizeUrl,
  getAwsQuickSessionStatus,
  getAwsQuickSessionResult,
  clearAwsQuickSession,
  pasteAwsQuickUrl,
  startJetbrainsProxy,
  stopJetbrainsProxy,
  registerJetbrainsSession,
  getJetbrainsSessionStatus,
  clearJetbrainsSession,
} from "@/lib/oauth/utils/server";
import { detectIdeInstalled } from "@/lib/oauth/utils/ideDetect";
import { ZED_HOSTED_CONFIG } from "@/lib/oauth/constants/oauth";

async function completeXaiManualCode(code, state) {
  const session = state ? getXaiSessionStatus(state) : null;
  if (!session) {
    throw new Error("xAI OAuth session not found; restart the login flow and paste the code again");
  }
  if (!code) throw new Error("Missing xAI authorization code");

  try {
    const tokenData = await exchangeTokens(
      "xai",
      code,
      session.redirectUri,
      session.codeVerifier,
      state
    );
    const connection = await createProviderConnection({
      provider: "xai",
      authType: "oauth",
      ...tokenData,
      expiresAt: tokenData.expiresIn
        ? new Date(Date.now() + tokenData.expiresIn * 1000).toISOString()
        : null,
      testStatus: "active",
    });
    clearXaiSession(state);
    stopXaiProxy();
    return {
      id: connection.id,
      provider: connection.provider,
      email: connection.email,
      displayName: connection.displayName,
    };
  } catch (err) {
    clearXaiSession(state);
    stopXaiProxy();
    throw err;
  }
}

/**
 * Dynamic OAuth API Route
 * Handles: authorize, exchange, device-code, poll
 */

// GET /api/oauth/[provider]/authorize - Generate auth URL
// GET /api/oauth/[provider]/device-code - Request device code (for device_code flow)
export async function GET(request, { params }) {
  try {
    const { provider, action } = await params;
    const { searchParams } = new URL(request.url);

    if (action === "authorize") {
      // Meta AI (WhatsApp): pairing flow, not OAuth. Report the sidecar state;
      // the modal runs its dedicated wa_pair UI (QR or phone code) and the
      // connection row is created through the normal POST /api/providers path.
      if (provider === "wameta") {
        const { ensureSidecar, sidecarStatus } = await import("@/lib/wameta/sidecar.js");
        const ensure = await ensureSidecar();
        const status = await sidecarStatus();
        return NextResponse.json({ flowType: "wa_pair", sidecar: { ...ensure, ...status } });
      }
      // Amazon Quick: two-hop loopback flow, the "authorize URL" is the
      // quick.aws.com/sn discovery page (nonce + callback port embedded);
      // the local proxy handles both hops. redirect_uri is the proxy
      // callback URL returned by start-proxy.
      if (provider === "aq") {
        const state = searchParams.get("state") || crypto.randomUUID();
        const stage = searchParams.get("stage") || "prod";
        // (Re)start the loopback listener: a retry after the 10-minute idle
        // timeout, a hop failure, or another tab's stop-proxy closes it, and a
        // client registered against a dead port can never receive the callback.
        const proxy = await startAwsQuickProxy();
        if (!proxy?.success || !proxy.callbackUrl) {
          return NextResponse.json(
            { error: `Could not start the loopback callback server: ${proxy?.reason || "unknown"}` },
            { status: 500 },
          );
        }
        // The live listener's port wins over any redirect_uri the client sends
        // (its value may come from an earlier attempt on a different port).
        const redirectUri = proxy.callbackUrl;
        // Validates + normalizes the loopback origin to http://<host>:<port>
        // (AWS OIDC public clients reject redirect URIs with a path).
        if (!registerAwsQuickSession({ state, redirectUri, stage })) {
          return NextResponse.json(
            {
              error:
                "redirect_uri must be a loopback URL with an explicit port: http://127.0.0.1:<port>, http://localhost:<port> or http://[::1]:<port>",
            },
            { status: 400 },
          );
        }
        const authData = await resolveAwsQuickAuthorizeUrl({ state, redirectUri, stage });
        return NextResponse.json(authData);
      }

      // Xiaomi Desktop: custom ECDH flow, generate keypair, start proxy, return authorize URL
      if (provider === "mimo") {
        const { generateKeyPair, buildAuthorizeUrl, getKeyName } = await import("@/lib/oauth/providers/xiaomi-mimo");
        const { publicKey, privateKeyDer } = generateKeyPair();
        const state = searchParams.get("state") || crypto.randomUUID();

        // Start the callback proxy (or reuse if already running)
        const proxyResult = await startXiaomiMimoProxy();
        if (!proxyResult.success) {
          return NextResponse.json({ error: `Failed to start callback server: ${proxyResult.reason}` }, { status: 500 });
        }

        // Register the session with the private key for decryption
        registerXiaomiMimoSession({ state, privateKeyDer });

        const redirectUri = proxyResult.callbackUrl;
        const authorizeUrl = buildAuthorizeUrl(publicKey, redirectUri, getKeyName());

        return NextResponse.json({
          state,
          authorizeUrl,
          url: authorizeUrl,
          redirectUri,
          port: proxyResult.port,
        });
      }

      let redirectUri = searchParams.get("redirect_uri");
      if (provider === "jetbrains" && (!redirectUri || !redirectUri.includes("localhost:62345"))) {
        redirectUri = "http://localhost:62345";
      } else if (!redirectUri) {
        redirectUri = (() => {
          const configuredBase = process.env.PUBLIC_BASE_URL || process.env.BASE_URL || process.env.NEXT_PUBLIC_BASE_URL;
          if (configuredBase && !configuredBase.includes("localhost") && !configuredBase.includes("127.0.0.1")) {
            return `${configuredBase.replace(/\/$/, "")}/callback`;
          }
          const host = request.headers.get("x-forwarded-host") || request.headers.get("host") || "";
          const proto = request.headers.get("x-forwarded-proto") || (host.includes("localhost") ? "http" : request.url.split(":")[0]);
          const isLocal = host.includes("localhost") || host.includes("127.0.0.1") || host.includes("[::1]");
          if (!isLocal && host) return `${proto}://${host}/callback`;
          return `${new URL(request.url).origin}/callback`;
        })();
      }
      // Collect provider-specific meta params (e.g. gitlab passes baseUrl, clientId, clientSecret)
      const reservedParams = new Set(["redirect_uri", "reconnectId"]);
      const meta = {};
      searchParams.forEach((value, key) => { if (!reservedParams.has(key)) meta[key] = value; });
      // Zed: derive native_app_port from the local callback URL so the RSA keypair
      // is bound to the port the proxy is actually listening on.
      if (provider === "zed") {
        try { const p = new URL(redirectUri).port; if (p) meta.nativeAppPort = p; } catch { /* ignore */ }
      }
      if (!getProviderNames().includes(provider === "kimi-coding" ? "kimi" : provider)) {
        return NextResponse.json(
          { error: `Provider '${provider}' does not support OAuth authentication.` },
          { status: 400 }
        );
      }
      const authData = await generateAuthData(provider, redirectUri, Object.keys(meta).length ? meta : undefined);
      if (authData?.state && searchParams.get("reconnectId")) {
        rememberReconnect(authData.state, searchParams.get("reconnectId"));
      }
      return NextResponse.json(authData);
    }

    if (action === "start-proxy") {
      // Trae/Windsurf/Zed use a dynamic-port local callback server (singleton session,
      // state is registered separately via /register-session after /authorize).
      if (provider === "trae") {
        const result = await startTraeProxy();
        return NextResponse.json(result);
      }
      if (provider === "windsurf") {
        const result = await startWindsurfProxy();
        return NextResponse.json(result);
      }
      if (provider === "zed") {
        // Prefer ZED_HOSTED_CONFIG.defaultNativeAppPort (58443) so the browser redirect
        // matches what Zed expects; falls back to a random port if it's busy.
        const result = await startZedProxy(searchParams.get("native_app_port") || ZED_HOSTED_CONFIG.defaultNativeAppPort);
        return NextResponse.json(result);
      }
      if (provider === "mimo") {
        const result = await startXiaomiMimoProxy();
        return NextResponse.json(result);
      }
      if (provider === "aq") {
        const result = await startAwsQuickProxy();
        return NextResponse.json(result);
      }
      if (provider === "jetbrains") {
        const appPort = searchParams.get("app_port") || 62345;
        const state = searchParams.get("state");
        const codeVerifier = searchParams.get("code_verifier");
        const redirectUri = searchParams.get("redirect_uri");
        const result = await startJetbrainsProxy(Number(appPort));
        let serverSide = false;
        if (result.success && state && codeVerifier && redirectUri) {
          serverSide = registerJetbrainsSession({ state, codeVerifier, redirectUri });
        }
        return NextResponse.json({ ...result, serverSide });
      }
      if (!["codex", "xai"].includes(provider)) {
        return NextResponse.json({ error: "Proxy only supported for codex/xai/trae/windsurf/zed/mimo/aq" }, { status: 400 });
      }
      const appPort = searchParams.get("app_port");
      if (!appPort) {
        return NextResponse.json({ error: "Missing app_port" }, { status: 400 });
      }
      const state = searchParams.get("state");
      const codeVerifier = searchParams.get("code_verifier");
      const redirectUri = searchParams.get("redirect_uri");
      const result = provider === "xai"
        ? await startXaiProxy(Number(appPort))
        : await startCodexProxy(Number(appPort));
      let serverSide = false;
      if (result.success && state && codeVerifier && redirectUri) {
        serverSide = provider === "xai"
          ? registerXaiSession({ state, codeVerifier, redirectUri })
          : registerCodexSession({ state, codeVerifier, redirectUri });
      }
      return NextResponse.json({ ...result, serverSide });
    }

    if (action === "poll-status") {
      const state = searchParams.get("state");
      if (!state) {
        return NextResponse.json({ error: "Missing state" }, { status: 400 });
      }
      let session;
      if (provider === "trae") session = getTraeSessionStatus(state);
      else if (provider === "windsurf") session = getWindsurfSessionStatus(state);
      else if (provider === "zed") session = getZedSessionStatus(state);
      else if (provider === "xai") session = getXaiSessionStatus(state);
      else if (provider === "codex") session = getCodexSessionStatus(state);
      else if (provider === "mimo") session = getXiaomiMimoSessionStatus(state);
      else if (provider === "aq") session = getAwsQuickSessionStatus(state);
      else if (provider === "jetbrains") session = getJetbrainsSessionStatus(state);
      else return NextResponse.json({ error: "Poll only supported for codex/xai/trae/windsurf/zed/mimo/aq/jetbrains" }, { status: 400 });
      if (!session) return NextResponse.json({ status: "unknown" });
      if (session.status === "done" || session.status === "error") {
        const payload = { ...session };
        if (provider === "aq") {
          // Like mimo this does not complete server-side: a done session
          // must survive until the client POSTs /exchange, that call clears it.
          // A failed one is cleared here instead.
          if (session.status === "error") {
            clearAwsQuickSession(state);
            stopAwsQuickProxy();
          }
          return NextResponse.json(payload);
        }
        if (provider === "mimo") {
          // Unlike the others this does not auto-exchange server-side, so a
          // finished session must survive until the client POSTs /exchange,
          // that call clears it. A failed one is cleared here instead.
          if (session.status === "error") {
            clearXiaomiMimoSession(state);
            stopXiaomiMimoProxy();
          }
          return NextResponse.json(payload);
        }
        if (provider === "trae") clearTraeSession(state);
        else if (provider === "windsurf") clearWindsurfSession(state);
        else if (provider === "zed") clearZedSession(state);
        else if (provider === "xai") clearXaiSession(state);
        else if (provider === "jetbrains") clearJetbrainsSession(state);
        else clearCodexSession(state);
        return NextResponse.json(payload);
      }
      return NextResponse.json({ status: session.status });
    }

    if (action === "stop-proxy") {
      if (provider === "trae") stopTraeProxy();
      else if (provider === "windsurf") stopWindsurfProxy();
      else if (provider === "zed") stopZedProxy();
      else if (provider === "xai") stopXaiProxy();
      else if (provider === "codex") stopCodexProxy();
      else if (provider === "mimo") stopXiaomiMimoProxy();
      else if (provider === "aq") stopAwsQuickProxy();
      else if (provider === "jetbrains") stopJetbrainsProxy();
      else return NextResponse.json({ error: "Proxy only supported for codex/xai/trae/windsurf/zed/mimo/aq/jetbrains" }, { status: 400 });
      return NextResponse.json({ success: true });
    }

    if (action === "ide-status") {
      // Detect whether the IDE is installed locally (used by import-token UX).
      if (provider !== "trae" && provider !== "windsurf") {
        return NextResponse.json({ error: "ide-status only supported for trae/windsurf" }, { status: 400 });
      }
      const status = await detectIdeInstalled(provider);
      return NextResponse.json(status);
    }

    if (action === "device-code") {
      const providerData = getProvider(provider);
      if (providerData.flowType !== "device_code") {
        return NextResponse.json({ error: "Provider does not support device code flow" }, { status: 400 });
      }

      const authData = await generateAuthData(provider, null);
      const startUrl = searchParams.get("start_url");
      const region = searchParams.get("region");
      const authMethod = searchParams.get("auth_method");
      const deviceOptions = provider === "kiro"
        ? {
            ...(startUrl ? { startUrl } : {}),
            ...(region ? { region } : {}),
            ...(authMethod ? { authMethod } : {}),
          }
        : undefined;
      
      // Providers that don't use PKCE for device code (Grok CLI HAR: plain device_code, no challenge).
      // NOTE: mm / mmg require PKCE S256 challenge, so they are
      // deliberately omitted here to pass authData.codeChallenge.
      const noPkceDeviceProviders = [
        "github",
        "kiro",
        "kimi",
        "kimi-coding",
        "kilocode",
        "cbcn",
        "cbai",
        "qoder",
        "qdcn",
        "gcli",
        "muse",
        "glm",
        "zcode",
        "nous",
        "freepi",
      ];
      let deviceData;
      if (noPkceDeviceProviders.includes(provider)) {
        deviceData = await requestDeviceCode(provider, undefined, deviceOptions);
      } else {
        // Qwen and other PKCE providers
        deviceData = await requestDeviceCode(provider, authData.codeChallenge, deviceOptions);
      }

      return NextResponse.json({
        ...deviceData,
        // Prefer the verifier the provider's requestDeviceCode generated for
        // itself (qoder rolls its own PKCE pair); fall back to the generic one.
        codeVerifier: deviceData.codeVerifier || authData.codeVerifier,
      });
    }

    if (action === "lease-status") {
      const MCODE_LEASE_PROVIDERS = ["mm", "mmg"];
      if (!MCODE_LEASE_PROVIDERS.includes(provider)) {
        return NextResponse.json({ error: "lease-status only supported for mm/mmg" }, { status: 400 });
      }
      const override = searchParams.get("data_dir");
      const dataDir = override ? String(override).trim() : resolveMcodeDataDir(null);
      try {
        const status = await requestStatus(dataDir);
        return NextResponse.json({ found: true, dataDir, ...status });
      } catch (error) {
        const code = error instanceof AuthLeaseError ? error.code : "INTERNAL_ERROR";
        return NextResponse.json({ found: false, dataDir, error: code, message: error.message });
      }
    }

    return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  } catch (error) {
    console.log("OAuth GET error:", error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

// POST /api/oauth/[provider]/exchange - Exchange code for tokens and save
// POST /api/oauth/[provider]/poll - Poll for token (device_code flow)
export async function POST(request, { params }) {
  try {
    const { provider, action } = await params;
    let body;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Invalid or empty request body" }, { status: 400 });
    }

    if (action === "lease-connect") {
      const MCODE_LEASE_PROVIDERS = ["mm", "mmg"];
      if (!MCODE_LEASE_PROVIDERS.includes(provider)) {
        return NextResponse.json({ error: "lease-connect only supported for mm/mmg" }, { status: 400 });
      }
      const dataDir = body?.dataDir ? String(body.dataDir).trim() : resolveMcodeDataDir(null);
      try {
        await requestLease(dataDir);
      } catch (error) {
        const code = error instanceof AuthLeaseError ? error.code : "INTERNAL_ERROR";
        return NextResponse.json({ error: error.message, code }, { status: 409 });
      }
      resolveLeaseEndpoint(dataDir);
      const existing = (await getProviderConnections({ provider }))
        .find((c) => c.authType === "mcode-lease" && resolveMcodeDataDir(c) === dataDir);
      if (existing) {
        return NextResponse.json({ success: true, connection: { id: existing.id, provider: existing.provider }, reused: true });
      }
      const connection = await createProviderConnection({
        provider,
        authType: "mcode-lease",
        name: provider === "mmg" ? "MiniMax Desktop (Lease, Global)" : "MiniMax Desktop (Lease)",
        providerSpecificData: { mcodeDataDir: dataDir },
        testStatus: "active",
      });
      return NextResponse.json({ success: true, connection: { id: connection.id, provider: connection.provider } });
    }

    if (action === "wa-complete") {
      // Meta AI (WhatsApp): finalize the pairing — create the connection row
      // (idempotent; the sidecar session is the real credential).
      if (provider !== "wameta") {
        return NextResponse.json({ error: "wa-complete is wameta-only" }, { status: 400 });
      }
      const existing = (await getProviderConnections({ provider })).find((c) => c.authType === "wa-device");
      if (existing) {
        return NextResponse.json({ success: true, connection: { id: existing.id, provider: existing.provider }, reused: true });
      }
      const connection = await createProviderConnection({
        provider,
        // authType "oauth" is what the providers-page cards filter on — a
        // custom value here makes the card show "No connections" forever.
        authType: "oauth",
        name: "Meta AI (WhatsApp)",
        testStatus: "active",
      });
      return NextResponse.json({ success: true, connection: { id: connection.id, provider: connection.provider } });
    }

    if (action === "register-session") {
      // Register proxy session out of URL query (state) + body (codeVerifier).
      // Zed's codeVerifier encodes the RSA private key, must stay out of URL/logs.
      const searchParams = new URL(request.url).searchParams;
      const state = searchParams.get("state") || body?.state;
      if (!state) return NextResponse.json({ error: "Missing state" }, { status: 400 });
      if (body?.reconnectId || searchParams.get("reconnectId")) {
        rememberReconnect(state, body?.reconnectId || searchParams.get("reconnectId"));
      }
      let ok = false;
      if (provider === "trae") ok = registerTraeSession({ state });
      else if (provider === "windsurf") ok = registerWindsurfSession({ state });
      else if (provider === "zed") ok = registerZedSession({ state, codeVerifier: body?.codeVerifier, systemId: body?.systemId });
      else if (provider === "aq") ok = !!getAwsQuickSessionStatus(state); // session registered at /authorize
      else return NextResponse.json({ error: "register-session only supported for trae/windsurf/zed/aq" }, { status: 400 });
      return NextResponse.json({ success: ok });
    }

    if (action === "paste") {
      // Amazon Quick paste-back fallback: accepts the browser's final address,
      // either the /callback?... hop-1 URL (saves discovery, retry required) or
      // the /?code&state final URL (completes the exchange).
      if (provider !== "aq") {
        return NextResponse.json({ error: "Paste-back only supported for aq" }, { status: 400 });
      }
      const url = String(body?.url || "").trim();
      if (!url) {
        return NextResponse.json({ error: "Missing url" }, { status: 400 });
      }
      try {
        const result = await pasteAwsQuickUrl(url);
        // Diagnosable without leaking the code/state: host + path + which params.
        try {
          const u = new URL(url);
          console.log(`[aq oauth] paste ok (${result.status}) host=${u.host} path=${u.pathname} params=${[...u.searchParams.keys()].join(",")}`);
        } catch {}
        return NextResponse.json(result);
      } catch (err) {
        try {
          const u = new URL(url);
          console.log(`[aq oauth] paste failed host=${u.host} path=${u.pathname} params=${[...u.searchParams.keys()].join(",")} : ${err.message}`);
        } catch {
          console.log(`[aq oauth] paste failed (unparseable url) : ${err.message}`);
        }
        return NextResponse.json({ error: err.message }, { status: 400 });
      }
    }

    if (action === "exchange") {
      const { code, redirectUri, codeVerifier, state, meta, systemId } = body;
      const reconnectId = body.reconnectId || takeReconnectId(state);
      const saveConnection = (payload) => saveOAuthConnection(payload, reconnectId);

      // Xiaomi MiMo: no token exchange needed, the callback already decrypted the sk.
      // Just read the session result and create the connection.
      if (provider === "mimo") {
        if (!state) {
          return NextResponse.json({ error: "Missing state" }, { status: 400 });
        }
        const session = getXiaomiMimoSessionStatus(state);
        if (!session || session.status !== "done" || !session.result) {
          return NextResponse.json(
            { error: session?.error || "OAuth session not completed. Please restart the login flow." },
            { status: 400 },
          );
        }
        const { uid, accessToken, baseUrl } = session.result;

        // Desktop-exclusive Preview models authenticate with the account-session
        // passToken, which only lives in MiMo Desktop's cookie store, attach it
        // to the connection so those models work right after OAuth.
        let passToken = null;
        try {
          passToken = await readDesktopPassToken();
        } catch {
          // Desktop not installed / cookie DB locked, preview models stay unavailable.
        }

        try {
          const connection = await saveConnection({
            provider: "mimo",
            authType: "oauth",
            accessToken,
            refreshToken: null,
            expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString(),
            email: uid ? `${uid}@xiaomi` : null,
            displayName: uid ? `Xiaomi ${uid}` : "Xiaomi MiMo",
            providerSpecificData: {
              uid: uid || null,
              baseUrl: baseUrl || "https://api.xiaomimimo.com/v1",
              authMethod: "oauth",
              mimoPassToken: passToken?.passToken || null,
              mimoUserId: passToken?.userId || null,
              mimoCUserId: passToken?.cUserId || null,
            },
            testStatus: "active",
          });
          clearXiaomiMimoSession(state);
          stopXiaomiMimoProxy();
          return NextResponse.json({
            success: true,
            connection: {
              id: connection.id,
              provider: connection.provider,
              email: connection.email,
              displayName: connection.displayName,
            },
          });
        } catch (err) {
          clearXiaomiMimoSession(state);
          stopXiaomiMimoProxy();
          return NextResponse.json({ error: err.message }, { status: 500 });
        }
      }

      // Amazon Quick: the proxy (or the paste-back flow) already completed the
      // two-hop exchange, read the settled session result and create the connection.
      if (provider === "aq") {
        if (!state) {
          return NextResponse.json({ error: "Missing state" }, { status: 400 });
        }
        const session = getAwsQuickSessionResult(state);
        if (!session || session.status !== "done" || !session.result) {
          return NextResponse.json(
            { error: session?.error || "OAuth session not completed. Please restart the login flow." },
            { status: 400 },
          );
        }
        const result = session.result;
        const { mapTokens } = await import("@/lib/oauth/providers/aws-quick");
        try {
          const tokenData = mapTokens(result.tokens, {
            userInfo: result.userInfo,
            discovery: result.discovery,
            stage: result.stage,
            clientId: result.clientId,
            clientSecret: result.clientSecret,
          });
          const connection = await saveConnection({
            provider: "aq",
            authType: "oauth",
            ...tokenData,
            // Contract with the gateway executor: expiresAt is epoch ms.
            expiresAt: tokenData.expiresIn
              ? Date.now() + tokenData.expiresIn * 1000
              : null,
            testStatus: "active",
          });
          clearAwsQuickSession(state);
          stopAwsQuickProxy();
          return NextResponse.json({
            success: true,
            connection: {
              id: connection.id,
              provider: connection.provider,
              email: connection.email,
              displayName: connection.displayName,
            },
          });
        } catch (err) {
          clearAwsQuickSession(state);
          stopAwsQuickProxy();
          return NextResponse.json({ error: err.message }, { status: 500 });
        }
      }

      // Trae/Windsurf: code is either a raw callback URL or a pasted token.
      // exchangeTokens() handles both paths; no PKCE, skip codex JWT extraction.
      if (provider === "trae" || provider === "windsurf") {
        const token = typeof code === "string" ? code.trim() : "";
        if (!token) {
          return NextResponse.json({ error: "Missing token or callback URL" }, { status: 400 });
        }
        try {
          const tokenData = await exchangeTokens(provider, token, null, null, state);
          const connection = await saveConnection({
            provider,
            authType: provider === "windsurf" ? "api_key" : "oauth",
            ...tokenData,
            expiresAt: tokenData.expiresIn
              ? new Date(Date.now() + tokenData.expiresIn * 1000).toISOString()
              : null,
            testStatus: "active",
          });
          return NextResponse.json({
            success: true,
            connection: {
              id: connection.id,
              provider: connection.provider,
              email: connection.email,
              displayName: connection.displayName,
            }
          });
        } catch (err) {
          return NextResponse.json({ error: err.message }, { status: 500 });
        }
      }

      // Detect if "code" is actually a raw JWT access token (starts with eyJ)
      if (code && code.startsWith("eyJ") && code.includes(".")) {
        const { extractCodexAccountInfo } = await import("@/lib/oauth/providers");
        const info = extractCodexAccountInfo(code);

        // Also decode JWT directly for ChatGPT website tokens which use
        // top-level account_id/plan_type instead of nested openai auth claims
        let directPayload = {};
        try {
          const b64 = code.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
          const padded = b64 + "=".repeat((4 - b64.length % 4) % 4);
          directPayload = JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
        } catch {}

        const accountId = info.chatgptAccountId || directPayload.account_id;
        const planType = info.chatgptPlanType || directPayload.plan_type;
        const email = info.email || directPayload.email;

        const providerSpecificData = { authMethod: "access_token" };
        if (accountId) providerSpecificData.chatgptAccountId = accountId;
        if (planType) providerSpecificData.chatgptPlanType = planType;

        const connection = await saveConnection({
          provider,
          authType: "access_token",
          accessToken: code,
          email: email || null,
          providerSpecificData,
          testStatus: "active",
        });

        return NextResponse.json({
          success: true,
          connection: {
            id: connection.id,
            provider: connection.provider,
            email: connection.email,
            displayName: connection.displayName,
          }
        });
      }

      // Cline and ClinePass use authorization_code without PKCE. Kimchi returns a browser token.
      const noPkceExchangeProviders = ["cline", "clinepass", "kimchi"];
      if (!code || !redirectUri || (!codeVerifier && !noPkceExchangeProviders.includes(provider))) {
        return NextResponse.json({ error: "Missing required fields" }, { status: 400 });
      }

      // Exchange code for tokens (meta carries provider-specific params, e.g. gitlab clientId/baseUrl).
      // systemId (Zed) is merged into meta so the login attempt's own id is
      // used instead of a freshly prepared one. Ignored by other providers.
      const tokenData = await exchangeTokens(provider, code, redirectUri, codeVerifier, state, {
        ...(meta || {}),
        ...(systemId ? { systemId } : {}),
      });

      // Save to database
      const connection = await saveConnection({
        provider,
        authType: "oauth",
        ...tokenData,
        expiresAt: tokenData.expiresIn 
          ? new Date(Date.now() + tokenData.expiresIn * 1000).toISOString() 
          : null,
        testStatus: "active",
      });

      return NextResponse.json({ 
        success: true, 
        connection: {
          id: connection.id,
          provider: connection.provider,
          email: connection.email,
          displayName: connection.displayName,
        }
      });
    }

    if (action === "poll") {
      const { deviceCode, codeVerifier, extraData } = body;
      const reconnectId = body.reconnectId || takeReconnectId(extraData?.state);
      const saveConnection = (payload) => saveOAuthConnection(payload, reconnectId);

      if (!deviceCode) {
        return NextResponse.json({ error: "Missing device code" }, { status: 400 });
      }

      // Providers that don't use PKCE for device code
      // NOTE: mm / mmg are deliberately NOT here. Their
      // /device-code leg sends a PKCE S256 challenge (see noPkceDeviceProviders
      // above), so the granted device code is bound to that challenge. Dropping
      // the verifier on /poll made the exchange fail with "this device code can
      // no longer be exchanged" AFTER a successful browser login, the OAuth
      // device code is single-use, so the failed attempt burned it. They now
      // fall through to the PKCE branch below, which forwards codeVerifier.
      const noPkceProviders = ["github", "kimi", "kimi-coding", "kilocode", "cbcn", "cbai", "glm", "zcode", "gcli", "muse", "nous", "freepi"];
      let result;
      if (noPkceProviders.includes(provider)) {
        // kimi needs extraData._kimiDeviceId for stable X-Msh-Device-Id (CLIProxyAPI parity)
        result = await pollForToken(provider, deviceCode, null, extraData);
      } else if (provider === "kiro") {
        // Kiro needs extraData (clientId, clientSecret) from device code response
        result = await pollForToken(provider, deviceCode, null, extraData);
      } else if (provider === "qoder" || provider === "qdcn") {
        // Qoder needs both the PKCE verifier (codeVerifier) and the machineId
        // captured at device-code time (extraData._qoderMachineId) so
        // mapTokens can persist it for COSY signing.
        if (!codeVerifier) {
          return NextResponse.json({ error: "Missing code verifier" }, { status: 400 });
        }
        result = await pollForToken(provider, deviceCode, codeVerifier, extraData);
      } else {
        // Qwen and other PKCE providers. extraData is forwarded because the
        // MiniMax Code providers ride this branch yet still need
        // extraData._minimaxPollByUser to pick user_code vs device_code.
        if (!codeVerifier) {
          return NextResponse.json({ error: "Missing code verifier" }, { status: 400 });
        }
        result = await pollForToken(provider, deviceCode, codeVerifier, extraData);
      }

      if (result.success) {
        // Save to database (legacy kimi-coding OAuth → dual-auth kimi)
        const providerId = provider === "kimi-coding" ? "kimi" : provider;
        // createProviderConnection dedupes on email, so a login for an account
        // that is already stored silently updates the existing row. The modal
        // used to hear only {id, provider}, so re-authorising the same GitHub /
        // Google account looked exactly like nothing happened, and when GitHub
        // auto-approved the *first* account it looked like the new one failed.
        const previous = await getProviderConnections({ provider: providerId }).catch(() => []);
        const reused = Boolean(
          result.tokens?.email &&
            previous?.some?.((c) => c.email && c.email === result.tokens.email),
        );
        const connection = await saveConnection({
          provider: providerId,
          authType: "oauth",
          ...result.tokens,
          expiresAt: result.tokens.expiresIn 
            ? new Date(Date.now() + result.tokens.expiresIn * 1000).toISOString() 
            : null,
          testStatus: "active",
        });

        return NextResponse.json({ 
          success: true, 
          reused,
          connection: {
            id: connection.id,
            provider: connection.provider,
            email: connection.email || result.tokens?.email || null,
            displayName: connection.displayName || result.tokens?.displayName || null,
          }
        });
      }

      // Still pending or error - don't create connection for pending states
      const isPending = result.pending || result.error === "authorization_pending" || result.error === "slow_down";

      return NextResponse.json({
        success: false,
        error: result.error,
        errorDescription: result.errorDescription,
        pending: isPending,
        // Server-side back-off (freepi): seconds the client must wait before
        // polling again. Dropping it makes the poll loop hammer the upstream.
        ...(result.retryAfter ? { retryAfter: result.retryAfter } : {}),
        // fatal: unrecoverable (e.g. post-exchange failure), client must stop polling and show it
        ...(result.fatal ? { fatal: true } : {}),
      });
    }

    if (action === "manual-code") {
      if (provider !== "xai") {
        return NextResponse.json({ error: "Manual code only supported for xai" }, { status: 400 });
      }
      const { code, state } = body;
      const reconnectId = body.reconnectId || takeReconnectId(state);
      const saveConnection = (payload) => saveOAuthConnection(payload, reconnectId);
      const connection = await completeXaiManualCode(String(code || "").trim(), String(state || "").trim());
      return NextResponse.json({ success: true, connection });
    }

    return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  } catch (error) {
    console.log("OAuth POST error:", error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
