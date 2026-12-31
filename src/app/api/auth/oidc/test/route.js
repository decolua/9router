import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { getSettings } from "@/lib/localDb";
import {
  assertOidcClientBinding,
  DEFAULT_SCOPES,
  fetchOidcDiscovery,
  getPublicOrigin,
  OidcConfigError,
  probeOidcClientSecret,
} from "@/lib/auth/oidc";
import { verifyDashboardAuthToken } from "@/lib/auth/dashboardSession";

const reply = (data, status = 200) => NextResponse.json(data, { status, headers: { "Cache-Control": "no-store" } });

export async function POST(request) {
  try {
    const settings = await getSettings();
    if (settings.requireLogin !== false) {
      const token = (await cookies()).get("auth_token")?.value;
      if (!await verifyDashboardAuthToken(token)) return reply({ error: "Unauthorized" }, 401);
    }

    const body = await request.json().catch(() => null);
    const fields = ["issuerUrl", "clientId", "scopes", "clientSecret"];
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        fields.some(key => Object.hasOwn(body, key) && typeof body[key] !== "string")) {
      return reply({ error: "Invalid OIDC test settings." }, 400);
    }

    const issuerUrl = (body.issuerUrl ?? settings.oidcIssuerUrl ?? "").trim();
    const clientId = (body.clientId ?? settings.oidcClientId ?? "").trim();
    const scopes = (body.scopes ?? settings.oidcScopes ?? "").trim() || DEFAULT_SCOPES;
    if (!issuerUrl || !clientId) return reply({ error: "Issuer URL and client ID are required." }, 400);

    let clientSecret = body.clientSecret?.trim() || "";
    if (!clientSecret && settings.oidcClientSecret) {
      assertOidcClientBinding(settings, issuerUrl, clientId);
      if (!Object.hasOwn(body, "clientSecret")) clientSecret = settings.oidcClientSecret.trim();
    }

    const discovery = await fetchOidcDiscovery(issuerUrl);
    const redirectUri = `${getPublicOrigin(request)}/api/auth/oidc/callback`;
    const secretProbe = await probeOidcClientSecret({
      issuerUrl,
      tokenEndpoint: discovery.token_endpoint,
      clientId,
      clientSecret,
      redirectUri,
    });

    const rejected = secretProbe.tested && secretProbe.valid === false;
    return reply({
      ok: !rejected,
      discoveryOk: true,
      clientSecretTested: secretProbe.tested,
      clientSecretValid: secretProbe.valid,
      issuerUrl,
      clientId,
      scopes,
      redirectUri,
      authorizationEndpoint: discovery.authorization_endpoint || "",
      tokenEndpoint: discovery.token_endpoint || "",
      jwksUri: discovery.jwks_uri || "",
      ...(rejected ? { error: secretProbe.message } : { message: secretProbe.message }),
    });
  } catch (error) {
    if (error instanceof OidcConfigError) return reply({ error: error.message }, 400);
    return reply({ error: "Could not verify the OIDC connection. Check the issuer and provider settings." }, 502);
  }
}
