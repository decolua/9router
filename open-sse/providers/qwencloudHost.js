// Shared host resolver for QwenCloud regional MaaS (sk-ws- / pay-as-you-go),
// QwenCloud Token Plan (sk-sp-), and Alibaba DashScope Intl endpoints.

export const QWENCLOUD_REGION_HOSTS = {
  "ap-southeast-1": "https://ap-southeast-1.maas.qwencloudapi.com",
  "token-plan": "https://token-plan.maas.qwencloudapi.com",
  "dashscope-intl": "https://dashscope-intl.aliyuncs.com",
};

export function resolveQwencloudBaseHost(credentials) {
  const region = credentials?.providerSpecificData?.region || credentials?.region;
  if (region && QWENCLOUD_REGION_HOSTS[region]) {
    return QWENCLOUD_REGION_HOSTS[region];
  }
  const key = String(credentials?.apiKey || "").trim();
  if (key.startsWith("sk-sp-")) {
    return QWENCLOUD_REGION_HOSTS["token-plan"];
  }
  return QWENCLOUD_REGION_HOSTS["ap-southeast-1"];
}
