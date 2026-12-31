import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import {
  buildSamlAuthorizeUrl,
  getSamlBaseUrl,
  getSamlRuntimeConfig,
  SAML_LOGIN_TTL_SEC,
} from "@/lib/auth/saml.js";
import { shouldUseSecureCookie } from "@/lib/auth/dashboardSession";

export async function GET(request) {
  const { enabled, settings } = await getSamlRuntimeConfig();
  const origin = getSamlBaseUrl(request, settings);
  try {
    if (!enabled) {
      return NextResponse.redirect(new URL("/login?error=saml_not_configured", origin));
    }

    const { authorizeUrl, requestId } = await buildSamlAuthorizeUrl(request, settings);

    const cookieStore = await cookies();
    cookieStore.set("saml_state", requestId, {
      httpOnly: true,
      secure: shouldUseSecureCookie(request),
      sameSite: "lax",
      path: "/",
      maxAge: SAML_LOGIN_TTL_SEC,
    });

    return NextResponse.redirect(authorizeUrl);
  } catch (error) {
    return NextResponse.redirect(
      new URL(`/login?error=${encodeURIComponent(error.message || "saml_start_failed")}`, origin)
    );
  }
}
