export function normalizeEnterpriseUrl(value) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("GitHub Enterprise URL is required");
  }

  let url;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("Invalid GitHub Enterprise URL");
  }

  if (
    url.protocol !== "https:" ||
    url.username || url.password || url.port ||
    url.pathname !== "/" || url.search || url.hash ||
    !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.ghe\.com$/.test(url.hostname)
  ) {
    throw new Error("GitHub Enterprise URL must be an HTTPS tenant URL on ghe.com");
  }
  return url.origin;
}

export function enterpriseApiUrl(enterpriseUrl) {
  const tenant = new URL(normalizeEnterpriseUrl(enterpriseUrl));
  return `https://api.${tenant.hostname}`;
}

export function copilotEnterpriseEndpoint(enterpriseUrl, endpoint) {
  const tenant = new URL(normalizeEnterpriseUrl(enterpriseUrl));
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error("Invalid Copilot API endpoint");
  }

  if (
    url.protocol !== "https:" ||
    url.username || url.password || url.port || url.search || url.hash ||
    url.hostname !== `copilot-api.${tenant.hostname}`
  ) {
    throw new Error("Copilot API endpoint must be the enterprise Copilot API host over HTTPS");
  }
  return url.href.replace(/\/+$/, "");
}

export function appendCopilotPath(baseUrl, path) {
  return `${baseUrl.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

export function rejectEnterpriseRelay(proxyOptions) {
  if (proxyOptions?.vercelRelayUrl) {
    throw new Error("Vercel relay is not supported for GitHub Enterprise credentials");
  }
}
