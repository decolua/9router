# 2026-12-25 · 12 changes

## Features

- **Back on Clean Neobrutalism** (`src/shared/styles/clean-neo.css`): the sheet returns to paper `#F1EEE5`, white slabs, ink `#121212` at 2px, coral `#FF7A59` and hard offset shadows, with the sidebar rail, single-row topbar and drawer kept from the shell rebuild.
- **A page kit on every dashboard page** (`src/shared/components/PageExtras.js`, `DashboardLayout.js`): an action bar with the breadcrumb (`Dashboard / Section / Page` plus a Live pill) and four working buttons — Copy base URL, API reference, Changelog and Search `⌘K` (opens the palette) — and an endcap with three cards: *This instance* (release, mode, base URL, chat route, copy button, Endpoint & keys, Instance settings), *Keyboard* (⌘K, ↑↓, ↵, Esc, Open menu search) and *Trace a call* (copy plus Activity logs, Request debug, GitHub). The endcap can be hidden and stays hidden via localStorage; the kit is skipped on Basic Chat.
- **Login page fills out** (`src/app/login/page.js`): the release band (What shipped in v24.12.2026, How sign-in works here, Where to go first with links into Endpoint, Provider connections and Usage), three link chips under the instance facts (API guide, Changelog, GitHub) and one eyebrow instead of two.
- **Sidebar menu without cards**: navigation groups are plain lists separated by hairlines, rows carry no border or shadow, and the active row is a flat coral pill.

## Fixes

- **Sidebar brand clipped**: the 9Router Proxy plate is full-width again with the version chip inside it.
- **Duplicate breadcrumb**: the root page reads `Dashboard / Overview` instead of `Dashboard / Dashboard / Overview`.
- **Topology map**: the router node (`9Router`) was clipped by the card edge with white text on white; it is an ink block with cream text now, provider nodes are paper cards, and the viewport is nudged 18/14px with tighter node padding.
- **Model Routes capacity adapters**: the toggle, label and Round/Add Model controls overlapped in the narrow column — the header stacks and the label wraps.
- **Tables and badges**: narrow table headers wrap instead of clipping, cell padding is tightened, and the sidebar `NEW` badge is a pill instead of a circle over the label.
- **Sub-navigation**: segmented and vertical sub-nav (Usage Overview/Logs/…, time ranges) are ink boxes with a coral active pill, matching the sidebar.

## Chores

- **Version bump**: `25.12.2026` in `package.json`; `next.config` stamps `APP_RELEASE` from this heading, so the topbar chip, login masthead and update banner read `v25-12-2026`.
- **Route sweep**: 16 dashboard routes at 1440px and 3 at 390px carry the page kit with zero horizontal overflow.

# 2026-12-24 · 13 changes

## Features

- **Manga skin** (`src/shared/styles/clean-neo.css`, `src/app/layout.js`): newsprint canvas `#f6f3ec` with a fixed halftone dot screen (black + faint red), ink `#111` outlines at 2.5–3px, slightly irregular panel radii, hard 2–7px offset print shadows, and one red print accent `#d62828`. Display type is **Bangers** (page titles, section headings, big numbers, tab labels, dialog titles) with a red misregistration text-shadow; body copy stays Inter.
- **Printed components**: panels, stat tiles, list rows and dialog sheets are white ink-framed boxes; sidebar groups are inked boxes with a red square bullet per section and a black active row with a red offset shadow; topbar is a single ink-ruled strip.
- **Ink tables**: black header bar with white display labels, hairline-ruled white rows, halftone-dot hover wash, no cell borders or zebra.
- **Controls**: buttons are white ink blocks that lift on hover (`translate(-1.5px)` + bigger shadow), primary actions are red with a white label, inputs are white boxes with a 2.5px frame, tabs are printed header labels with a black active tab, segmented sub-nav becomes an inked box with a tinted pill, and the login "factory password" note is a speech bubble.
- **Left sidebar as an iOS-style grouped list**: 268px rail, one group per section, slide-over drawer with hamburger below 1024px; topbar holds the page title, Search `⌘K`, bell and apps menu.
- **Footer removed** from every dashboard page and the login screen; login copy is "Manage this router." with a concrete sub-line.
- **Update banner is one strip**: icon, version, one-line summary and actions in a single row.
- **Android pass**: compact topbar, single-column drawer list, horizontal sub-nav chips on Usage, short-phone login fold, landscape chrome, safe-area insets.

## Fixes

- **FreePI HTTP 426 `upgrade_required`**: an `/ads/next` call sent without the CLI's `x-ad-layout: 2` header poisoned the `x-session-id` so later chat completions were rejected as an "unofficial Freepi client"; `open-sse/executors/freepi.js` now sends `x-ad-layout: 2` on the launch handshake and the ad cycle (verified through `/v1/chat/completions` for non-stream, stream, `deepseek-v4.1-flash` and `particle`).
- **FreePI API-key transport**: API-key connections use the official Inference API (`https://inference.freepi.ai/v1/chat/completions`, plain Bearer key, no CLI headers, no ad cycle, no single-slot queue).
- **Legibility pass**: big display numbers no longer clip under Bangers metrics, colour-coded stat values print in ink with the red shadow, the login segmented control is ink instead of amber, provider logo plates use newspaper grey `#cfc9bd` so both dark and pale marks read, and CSS-uppercased labels stay neutralised app-wide.
- **Mobile overflow**: titles ellipsize, search and guide controls collapse, and routes were swept at 1440px and 390px with zero horizontal overflow.

## Chores

- Version bump to `24.12.2026`; earlier skin layers stay in `clean-neo.css` behind token overrides so they can be restored by swapping one block.
