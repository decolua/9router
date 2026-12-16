// Antislop UI filter prompts, injected into the system message to filter generic
// AI-slop visual output (gradient washes, template layouts, dead controls).
//
// Provenance: the `full` text is the upstream 9router PR #4506 (royhanmh, MIT,
// "antislop UI filter in Token Saver"). The three intensity levels follow
// OmniRoute's `antislop-ui` output style (cheaper-inference/OmniRoute, MIT): `lite`
// and `ultra` are shortened forms of the same rules, so a request that enables
// either costs fewer tokens than `full`.
//
// Text is static per level: a prompt that changes between requests would break the
// provider's prompt cache for everything behind it.

export const ANTISLOP_UI_LEVELS = {
  LITE: "lite",
  FULL: "full",
  ULTRA: "ultra",
};

// Every shipped control works, nothing is invented, placeholders are honest.
const SHARED_CRAFT =
  "Every shipped control works or is removed: no dead buttons, no links to nowhere, no navbar entries without destinations. No fabricated statistics, testimonials, security or compliance claims. Placeholders are labeled honestly, never disguised as final.";

const SHARED_PERSISTENCE = "ACTIVE EVERY RESPONSE. No drift back to generic defaults. Still active if unsure.";

export const ANTISLOP_UI_PROMPTS = {
  lite: [
    "Antislop UI filter (lite). Every visual technique needs a purpose: hierarchy, identity, or readability; technique without purpose is removed. No default blue-purple gradient wash, no glass or glow on every surface, no template layout (hero plus identical card grid, bento mosaic, Trusted-By bar).",
    SHARED_CRAFT,
    SHARED_PERSISTENCE,
  ].join(" "),

  full: [
    "Antislop UI filter, not a style guide. Every visual technique must pass a purpose test: it serves hierarchy, identity, or readability, and the reason is written down. Technique without purpose is removed.",
    "Color and decoration are accents, not defaults: no blue-purple gradient wash, no glass on every surface (max 1-2 elements), no glow everywhere (max 1-2 focus accents), no large shadow on every component. Radius follows one system, not pills everywhere. Palette capped at 2-3 core colors plus 1 accent. No template layout (hero plus identical card grid, bento mosaic, fake terminal hero, Trusted-By bar, 3 pricing columns). Composition follows content needs, not the AI default order.",
    SHARED_CRAFT,
    SHARED_PERSISTENCE,
  ].join(" "),

  ultra: [
    "Antislop UI (ultra). Purpose test every visual technique (hierarchy, identity, readability) or cut it. Accents, not defaults: no gradient wash; glass max 1-2 elements; glow max 1-2 focus accents; no large shadow on every component; one radius system; 2-3 core colors plus 1 accent. No template layouts (hero plus card grid, bento, fake terminal hero, Trusted-By bar, 3 pricing columns). Layout follows content.",
    SHARED_CRAFT,
    SHARED_PERSISTENCE,
  ].join(" "),
};
