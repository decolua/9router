# 2026-12-24 · 13 changes

## Features

- **Glass skin** (`src/shared/styles/clean-neo.css`): a dark aurora canvas (`#0a1120` with blue, amber and indigo blooms from fixed radial gradients), frosted chrome — topbar, sidebar, dialogs, command palette and the login card use `backdrop-filter: blur(22–28px) saturate(150%)` — translucent white borders, and a single amber accent `#ffb454` with ink labels on filled controls.
- **No cards, no table chrome**: panels, cards, stat tiles and banner strips lose their slab, border and shadow; separation comes from spacing and 1px hairlines. Tables render as hairline list rows (quiet label row, no cell borders, no radius), and tabs are underline-only on glass.
- **Left sidebar as an iOS-style grouped list** (`src/shared/components/Sidebar.js`, `src/shared/components/layouts/DashboardLayout.js`): 268px frosted rail with one group per section and a tinted active row; the topbar is a single line (page title, Search `⌘K`, bell, apps menu); below 1024px the sidebar becomes a slide-over drawer opened from a hamburger.
- **Footer removed** from all dashboard pages and from the login screen: no "v24-12-2026 · self-hosted routing control plane" strip and no Changelog / Endpoint / Settings / GitHub links.
- **Login rework**: headline is "Manage this router." with a concrete sub-line, the tracked-cap tagline and eyebrow are gone, labels read in sentence case, and the factory-password hint is a hairline note instead of a boxed card.
- **Dialog frame rebuild** (`src/shared/components/Modal.js`, `ChangelogModal.js`): frosted slab with a title row and square close control, scrollable body, hairline footer, portaled to `<body>`; key, connection, model picker and confirm dialogs inherit it.
- **Update banner is one strip** (`src/shared/components/UpdateBanner.js`): icon, "Update available", version, one-line summary and actions on a single row instead of dumping release notes above every page.
- **Android pass**: compact topbar, single-column drawer list with 42px rows, horizontal sub-nav chips on Usage, short-phone login fold, tablet headline, landscape chrome, safe-area insets.
- **Copy cleanup**: "Traffic desk" kicker removed, hero reads "One URL for every client.", "WELCOME TO 9ROUTER" and "BULK EDIT" read in sentence case, and CSS-uppercased labels are neutralised app-wide.

## Fixes

- **FreePI HTTP 426 `upgrade_required`**: an `/ads/next` call sent without the CLI's `x-ad-layout: 2` header poisoned the `x-session-id` so every later chat completion was rejected as an "unofficial Freepi client"; `open-sse/executors/freepi.js` now sends `x-ad-layout: 2` on the launch handshake and the ad cycle (verified through `/v1/chat/completions` for non-stream, stream, `deepseek-v4.1-flash` and `particle`).
- **FreePI API-key transport**: API-key connections use the official Inference API (`https://inference.freepi.ai/v1/chat/completions`, plain Bearer key, no CLI headers, no ad cycle, no single-slot queue); a remaining policy 426 is rewritten with the fix (`https://freepi.ai/dashboard/api`).
- **Glass contrast sweep**: 20 routes audited for dark-text-on-dark and bright slabs — none left; filled amber controls always take ink labels, and provider logo plates use a mid-slate `#8f9bb0` so both dark and pale marks read on the glass.
- **Mobile overflow**: page titles ellipsize, search and guide controls collapse, and routes were swept at 1440px and 390px with zero horizontal overflow.

## Chores

- `handdrawn.css` and the earlier neobrutalist token set stay in the tree unimported, so the previous skins can be restored by swapping one import line.
- Version bump to `24.12.2026`.
