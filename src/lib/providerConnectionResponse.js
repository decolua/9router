import { AI_PROVIDERS } from "@/shared/constants/providers";

export function usesAwsCredentialForm(provider) {
  return AI_PROVIDERS[provider]?.credentialForm === "aws";
}

export function toProviderConnectionResponse(connection) {
  const { apiKey, accessToken, refreshToken, idToken, ...safe } = connection;

  if (!connection.providerSpecificData) {
    return safe;
  }

  // Credentials that live inside providerSpecificData must never reach the client.
  const { sessionToken, opendesignControlKey, dpopJwk, ...providerSpecificData } = connection.providerSpecificData;
  if (connection.provider === "github-enterprise") {
    delete providerSpecificData.copilotToken;
    return { ...safe, providerSpecificData };
  }
  if (!usesAwsCredentialForm(connection.provider) && opendesignControlKey === undefined && dpopJwk === undefined) {
    return safe;
  }

  return { ...safe, providerSpecificData };
}
