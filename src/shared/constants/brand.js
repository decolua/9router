// Brand SSOT — the only place the product identity is defined.
//
// Thin branding layer: components import BRAND instead of hardcoding the name, so
// merging upstream (decolua/9router) never needs a project-wide find/replace.
//
// NEXT_PUBLIC_* values are inlined at build time (Next.js). The defaults below are
// the production identity, so no build args are required.

const env = (key, fallback) => {
  const v = process.env[key];
  return typeof v === "string" && v.trim() ? v.trim() : fallback;
};

export const BRAND = {
  name: env("NEXT_PUBLIC_APP_NAME", "Agentopia Hub"),
  shortName: env("NEXT_PUBLIC_APP_SHORT_NAME", "Agentopia"),
  // Concept: a gathering place (perkumpulan) of LLMs behind one gateway.
  subtitle: env("NEXT_PUBLIC_APP_SUBTITLE", "Unified Multi-LLM Collective & Model Gateway"),
  tagline: env(
    "NEXT_PUBLIC_APP_TAGLINE",
    "Where LLMs gather: one OpenAI-compatible endpoint for chat, embedding, image, speech and curated model combos."
  ),
  url: env("NEXT_PUBLIC_APP_URL", "https://hub.agentopia.ai.id"),
  parentUrl: env("NEXT_PUBLIC_PARENT_URL", "https://agentopia.ai.id"),
  // Donate stays hidden by default: the slot is reserved for Agentopia monetization.
  showDonate: env("NEXT_PUBLIC_SHOW_DONATE", "false") === "true",
  themeColor: "#171A2B",
  backgroundColor: "#171A2B",
};
