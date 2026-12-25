# 2026-12-24 · 13 changes

## Features

- **One-row topbar + menu sheet** (`src/shared/components/Header.js`, `src/shared/styles/clean-neo.css`): the dashboard keeps the Clean Neobrutalism skin (paper `#F1EEE5`, ink outlines, coral `#FF7A59`, hard offset shadows) but the chrome is rebuilt — brand mark, wordmark and a mono version chip, the page title, a 36px icon row, a Search chip with `⌘K`, and a coral `Menu` button that opens the sheet (groups in columns, coral active row). The second navigation bar is gone, so every page gains 46px of height.
- **Footer removed** from all dashboard pages (`src/shared/components/layouts/DashboardLayout.js`) and from the login screen (`src/app/login/page.js`): no more "v24-12-2026 · self-hosted routing control plane" strip or its Changelog / Endpoint / Settings / GitHub links.
- **Login rework**: headline is "Manage this router." with a concrete sub-line, the tracked-cap tagline and eyebrow are gone, labels read in sentence case, and the password reveal control sits inside the input.
- **Dialog frame rebuild** (`src/shared/components/Modal.js`, `ChangelogModal.js`): paper header with a title and square close control, scrollable body, paper footer, portaled to `<body>` so the topbar can no longer cover it; key, connection, model picker and confirm dialogs inherit it, and the changelog dialog is a two-tab release ledger.
- **Update banner is one strip** (`src/shared/components/UpdateBanner.js`): icon, "Update available", version, one-line summary and the actions share a single row instead of dumping release notes above every page.
- **Android pass**: compact topbar, single-column menu sheet with 44px rows, horizontal sub-nav chips on Usage, short-phone login fold, tablet headline, landscape chrome, safe-area insets.
- **Copy cleanup**: "Traffic desk" kicker removed, hero reads "One URL for every client.", "WELCOME TO 9ROUTER" and "BULK EDIT" read in sentence case, and CSS-uppercased labels are neutralised app-wide.

## Fixes

- **FreePI HTTP 426 `upgrade_required`**: an `/ads/next` call sent without the CLI's `x-ad-layout: 2` header poisoned the `x-session-id` so every later chat completion was rejected as an "unofficial Freepi client"; `open-sse/executors/freepi.js` now sends `x-ad-layout: 2` on the launch handshake and the ad cycle (verified through `/v1/chat/completions` for non-stream, stream, `deepseek-v4.1-flash` and `particle`).
- **FreePI API-key transport**: API-key connections use the official Inference API (`https://inference.freepi.ai/v1/chat/completions`, plain Bearer key, no CLI headers, no ad cycle, no single-slot queue); a remaining policy 426 is rewritten with the fix (`https://freepi.ai/dashboard/api`).
- **Contrast and palette**: colour families, `--md-*` tokens and hard-coded hex values were remapped to the paper/coral/leaf/cobalt palette; unreadable brand-tinted text, the changelog "in use" tag and pale icon tiles were corrected.
- **Provider logo plate**: light logo marks (FreePI) get a paper plate inside `.provider-logo-frame` so they no longer read as an empty white square.
- **Mobile overflow**: page titles ellipsize, search/guide controls collapse, and 20 routes were swept at 1440px and 390px with zero horizontal overflow.

## Chores

- `handdrawn.css` stays in the tree unimported so the previous skin can be restored by swapping one import line.
- Version bump to `24.12.2026`.
