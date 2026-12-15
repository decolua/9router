import { CURSOR_CONFIG } from "../constants/oauth.js";
import { isDpopPrivateJwk } from "open-sse/utils/dpop.js";

const cursor = {
  config: CURSOR_CONFIG,
  flowType: "import_token",
  // Cursor uses import token flow - tokens are extracted from local SQLite database
  // No OAuth flow needed, handled by /api/oauth/cursor/import route
  mapTokens: (tokens) => ({
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken || null,
    expiresIn: tokens.expiresIn || 86400,
    providerSpecificData: {
      machineId: tokens.machineId,
      authMethod: "imported",
      ...(isDpopPrivateJwk(tokens.dpopJwk) ? { dpopJwk: tokens.dpopJwk, tokenType: "DPoP" } : {}),
    },
  }),
};

export default cursor;
