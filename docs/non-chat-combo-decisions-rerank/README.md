**Date:** 2026-12-28
**Feature:** Non-Chat Combo Expansion & `/v1/decisions` + `/v1/rerank` Endpoints

# Non-Chat Combo Expansion & Decisions/Rerank Proposal: Unified Routing untuk Model Non-Chat

Pembaruan ini menambahkan dukungan *combo expansion* (fallback/round-robin) pada endpoint non-chat `/v1/embeddings` dan `/v1/systemone`, menambahkan dua endpoint baru `/v1/decisions` dan `/v1/rerank`, serta memastikan header kustom (`providerSpecificData.customHeaders`, misalnya header Cloudflare Zero Trust Access) diteruskan ke node kompatibel pada seluruh endpoint non-chat.

## 1. The Problem
Sebelumnya, hanya endpoint chat/media tertentu (`/v1/chat/completions`, `/v1/audio/speech`, `/v1/images/generations`, `/v1/search`, `/v1/web/fetch`) yang mendukung ekspansi combo melalui `getComboModels()` + `handleComboChat()`. Akibatnya:
- Combo `agp-embed-bge-m3` di `POST /v1/embeddings` gagal `400 Invalid model format`.
- Combo `agp-decision` di `POST /v1/systemone` gagal `400 Invalid model format`, dan `systemoneCore.js` menolak node dinamis `openai-compatible-*` (seperti `lite`).
- Endpoint `POST /v1/decisions` dan `POST /v1/rerank` belum tersedia (`404 Next.js`).
- Endpoint non-chat belum menggabungkan `credentials.providerSpecificData.customHeaders` seperti yang sudah diterapkan di `open-sse/executors/default.js`.

## 2. The Solution
- Membuat helper bersama `open-sse/utils/compatibleHeaders.js` untuk normalisasi URL endpoint kompatibel (`buildCompatibleEndpointUrl`) dan penggabungan header kustom (`mergeCustomHeaders`).
- Menambahkan `getComboModels()` + `handleComboChat()` (dengan `enforceKeyAccess` dijalankan sebelum ekspansi combo) ke `src/sse/handlers/embeddings.js` dan `src/sse/handlers/systemone.js`.
- Memperluas `open-sse/handlers/embeddingProviders/openaiCompatNode.js` dan `open-sse/handlers/systemoneCore.js` agar mendukung node `openai-compatible-*` beserta `customHeaders`.
- Menambahkan handler core, handler SSE, dan route API untuk `POST /v1/decisions` dan `POST /v1/rerank`.

---

## 3. General Implementation Guide
File yang ditambah/diubah di `/home/vnot/docker/9router`:

- **Baru:**
  - `open-sse/utils/compatibleHeaders.js` — `isCompatibleNodeProvider`, `mergeCustomHeaders`, `buildCompatibleEndpointUrl`.
  - `open-sse/handlers/decisionsCore.js` — validator (`{ input, predicate }` maupun `{ state, questions/fields }`) + core HTTP forwarder.
  - `src/sse/handlers/decisions.js` — auth, key-access, combo expansion, account fallback, usage logging.
  - `src/app/api/v1/decisions/route.js` — route `OPTIONS` & `POST /v1/decisions`.
  - `open-sse/handlers/rerankCore.js` — validator (`query`, `documents`) + core HTTP forwarder.
  - `src/sse/handlers/rerank.js` — auth, key-access, combo expansion, account fallback, usage logging.
  - `src/app/api/v1/rerank/route.js` — route `OPTIONS` & `POST /v1/rerank`.
- **Diubah:**
  - `open-sse/handlers/embeddingProviders/openaiCompatNode.js` — gunakan `buildCompatibleEndpointUrl` & `mergeCustomHeaders`.
  - `src/sse/handlers/embeddings.js` — tambahkan combo expansion (`handleSingleModelEmbeddings`).
  - `open-sse/handlers/systemoneCore.js` — dukung `openai-compatible-*` & `mergeCustomHeaders`.
  - `src/sse/handlers/systemone.js` — tambahkan combo expansion (`handleSingleModelSystemone`).

Wildcard rewrite `/v1/:path*` → `/api/v1/:path*` di `next.config.mjs` otomatis mengekspos `/v1/decisions` dan `/v1/rerank` setelah container di-rebuild secara manual:

```bash
docker compose -f /home/vnot/docker/9router/docker-compose.yml up -d --build && docker system prune -f
```

---

## 4. Conclusion
Dengan perubahan ini, kelima combo Agentopia (`agp-fast`, `agp-reasoning`, `agp-decision`, `agp-embed-bge-m3`, `agp-rerank`) memiliki jalur endpoint, ekspansi combo, dan penerusan `customHeaders` yang konsisten di `hub.agentopia`.

**Last Updated:** 2026-12-28
