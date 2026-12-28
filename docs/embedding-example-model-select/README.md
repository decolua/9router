# Embedding Example Card — Model Picker Proposal

**Date:** 2026-12-24
**Feature:** custom embedding example — model dropdown from registered models

# Proposal: Replace free-text model input with a registered-models dropdown in the Embedding Example card

## 1. The Problem

For custom embedding nodes (e.g. `custom-embedding-*` → LiteLLM upstream), the **Example** panel rendered the Model field as a free-text `<input>`. Users pasted the already-prefixed id (`metadeh/qwen3-embd-cf`, copied from the Models card) and the component then concatenated the node prefix again:

```js
modelFull = `${providerAlias}/${selectedModel}`   // "metadeh/metadeh/qwen3-embd-cf"
```

`parseModel()` splits on the first `/`, so the upstream request carried `model: "metadeh/qwen3-embd-cf"` — an unknown name that the provider rejected with a generic **403 "not available for this API key"** error, plus a 2-minute model lock. The message is misleading because the key itself was healthy; only the double prefix was wrong. Verified by reproduction against the live gateway.

Secondary gaps: no hint that the prefix is added automatically; the copy button on the Models card copies the prefixed form, encouraging paste-back.

## 2. The Solution

In `src/app/(dashboard)/dashboard/media-providers/[kind]/[id]/components/EmbeddingExampleCard.js`:

1. **Registered-models dropdown** — for custom nodes, fetch `/api/models/custom` (the same source as the Models card) filtered by `providerAlias` + kind `embedding`, and render a `<select>` beside a read-only `prefix/` badge. Default selection = first registered model.
2. **Prefix normalization guard** — `normalizedSelectedModel` strips any leading `${providerAlias}/` before building `modelFull`, so a pasted prefixed id can never produce a double prefix.
3. **Fallback** — when no models are registered yet, keep the free-text input plus an italic hint: type the ID without prefix, or use "Add Model".
4. **Reactive refresh** — listen to the existing `customModelChanged` window event so Add/Delete Model in the card above instantly updates the dropdown.
5. Non-custom providers keep the original built-in `<select>` untouched.

## 3. General Implementation Guide

- Keep CRLF line endings of the file intact.
- Reuse `getModelKind`-equivalent logic `(m.kind || m.type)` consistent with `ModelsCard.js` filtering.
- Do not alter volume mappings, DB schema, or request routing; change is UI-layer only.
- After deploy, verify via dashboard Run: selecting `metadeh/qwen3-embd-cf` returns a vector; request body must contain exactly one `metadeh/` prefix.

## 4. Conclusion

The double-prefix bug is structurally eliminated: the Model value now comes from a curated list identical to the visible Models card, and a defensive normalization makes even manual/pasted input safe. Misleading 403s caused by typos in the Example panel should disappear.

**Last Updated:** 2026-12-24