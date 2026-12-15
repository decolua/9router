import { LINTAS_OAUTH_CONFIG } from "../constants/oauth.js";

/**
 * Lintas AI sign-in.
 *
 * A public client with PKCE: there is no `client_secret`, because the party
 * asking is an application installed on the user's own machine and a secret
 * shipped inside it is not a secret. The verifier is what proves the client that
 * started the flow is the one finishing it.
 *
 * The consent screen lives on Lintas AI's web application and the token endpoint
 * on its API — two origins, because one is rendered for a person and the other is
 * called by this process.
 */
const lintas = {
  config: LINTAS_OAUTH_CONFIG,
  flowType: "authorization_code_pkce",

  buildAuthUrl: (config, redirectUri, state, codeChallenge) => {
    const params = new URLSearchParams({
      client_id: config.clientId,
      response_type: "code",
      redirect_uri: redirectUri,
      scope: config.scope,
      state,
      // `S256` only. `plain` is accepted by the spec and defeats the point: the
      // challenge would equal the verifier, so a code read off a redirect could
      // be exchanged by whoever read it.
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
    });

    return `${config.authorizeUrl}?${params.toString()}`;
  },

  exchangeToken: async (config, code, redirectUri, codeVerifier) => {
    const response = await fetch(config.tokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: config.clientId,
        code,
        code_verifier: codeVerifier,
        redirect_uri: redirectUri,
      }),
    });

    if (!response.ok) {
      // The endpoint answers `{ error, error_description }`; surfacing both keeps
      // the modal's message useful instead of a bare status code.
      const text = await response.text();
      let detail = text;
      try {
        const parsed = JSON.parse(text);
        detail = parsed.error_description || parsed.error || text;
      } catch {
        /* not JSON — keep the body as it arrived */
      }
      throw new Error(`Token exchange failed: ${detail}`);
    }

    return await response.json();
  },

  /**
   * Nothing to fetch after the exchange.
   *
   * Most providers here call a `userinfo` endpoint to name the connection. Lintas
   * AI already answers with the account id on the token response, and a second
   * round trip would only be a way to fail after the credential was already
   * minted.
   */
  mapTokens: (tokens) => ({
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token || null,
    // Lintas AI names the account on the token response, so no second round trip
    // is needed just to label the row.
    email: tokens.account?.email || null,
    displayName: tokens.account?.email || null,
    expiresIn: tokens.expires_in,
    providerSpecificData: {
      // Kept so a later refresh can be traced to the client that obtained it.
      clientId: LINTAS_OAUTH_CONFIG.clientId,
      ...(tokens.account?.id ? { accountId: tokens.account.id } : {}),
    },
  }),
};

export default lintas;