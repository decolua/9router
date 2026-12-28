**Date:** 2026-12-14
**Feature:** Opsi D Auto-Update Pipeline (Fork-First Staging Sync + AI Auto-Resolve `premium`)

# Opsi D Auto-Update Proposal: Fork-First Staging Sync with AI Auto-Resolve & Minimal UI Surface

Opsi D memperbarui mekanisme tombol **Update** di 9Router agar seluruh proses sinkronisasi dari repositori resmi (`decolua/9router`) menuju fork pengguna (`vnot-programming/9router`) dilakukan di *staging workspace* terpisah dengan dukungan **AI Auto-Resolve** menggunakan model `premium` milik 9Router serta *verification gate* kompilasi Docker, sebelum VPS produksi (`/home/vnot/docker/9router`) menarik kode bersih dari fork dan melakukan *rebuild* lokal.

## 1. The Problem
Sebelumnya, tombol Update di antarmuka web mengeksekusi `git merge origin/master` secara langsung di folder produksi `/home/vnot/docker/9router`:
1. Setiap kali upstream merombak file UI inti (`HeaderMenu.js`, `Sidebar.js`, `AddApiKeyModal.js`) atau `package.json`, *merge* otomatis sering gagal karena puluhan baris kode kustom disisipkan langsung di file-file tersebut.
2. Folder produksi VPS menjadi tidak sinkron (lebih maju puluhan *commit*) dibanding repositori fork GitHub `vnot-programming/9router`.
3. Batas waktu *polling* UI hanya 5 menit, padahal *clean Docker build* dapat memakan waktu ~5–6 menit.

## 2. The Solution
Menerapkan arsitektur gabungan **Opsi D (Minimal-Footprint UI + Fork-First Staging Sync + AI Auto-Resolve `premium`)**:
1. **Isolasi Komponen UI:** Memindahkan seluruh *state machine*, *polling* (timeout 12 menit, *auto-resume* saat refresh tab), modal konfirmasi, dan overlay progres ke modul mandiri `src/shared/components/AutoUpdateController.js`, sehingga perubahan pada `HeaderMenu.js` dan `Sidebar.js` hanya berupa beberapa baris pemanggilan komponen.
2. **Pembersihan Patch Duplikat:** Menghapus entri duplikat `@cf/cloudflare/clairic` di `open-sse/providers/registry/cloudflare-ai.js` yang sudah diadopsi upstream.
3. **Stage 1 (Staging Sync di `/home/vnot/extra_disk/general/9router-updater-staging`):**
   - Menarik `origin/master` (`decolua/9router`) dan `my9routerfork/vnot-production` (`vnot-programming/9router`).
   - Melakukan *merge* di *staging*. Jika terjadi konflik, memanggil `ai_resolver.py` (model `premium` via `http://127.0.0.1:20128/v1/chat/completions`) dengan 4 *guardrail* ketat:
     - *Deny-list* file kritis (`docker-compose.yml`, `Dockerfile`, `.env*`, `src/dashboardGuard.js`, migrasi DB, workflow, biner).
     - Batas maksimal 6 file konflik & ukuran file maks 180 KB.
     - Validasi *zero conflict markers*, anti-truncation, dan validasi JSON (`package.json` wajib cocok versi upstream).
     - **Hard Verification Gate:** Menjalankan `docker build` di *staging* sebelum mengizinkan `git push my9routerfork vnot-production`.
4. **Stage 2 (Production Deploy di `/home/vnot/docker/9router`):**
   - Menarik kode terverifikasi via `git merge --ff-only my9routerfork/vnot-production` dari `vnot-programming/9router`.
   - Menjalankan `docker compose up -d --build` (memanfaatkan *warm BuildKit cache* dari tahap verifikasi staging) dan `docker system prune -f`. Volume `./data:/app/data` tetap terjaga utuh.

---

## 3. General Implementation Guide

### File yang Ditambahkan / Dimodifikasi di Repositori 9Router
- `src/shared/components/AutoUpdateController.js` *(baru)*: Hook `useAutoUpdate()` (timeout 12 menit, auto-resume polling), `<AutoUpdateConfirmModal />`, dan `<AutoUpdateOverlay />`.
- `src/shared/components/HeaderMenu.js`: Dirampingkan (-65 baris konflik) agar hanya memanggil `<AutoUpdateConfirmModal />`.
- `src/shared/components/Sidebar.js`: Dirampingkan (-97 baris konflik) agar mempertahankan banner `↑ New version available` + tombol `Update now` dan memanggil `<AutoUpdateConfirmModal />` serta `<AutoUpdateOverlay />`.
- `src/app/api/auto-update/route.js`: Mendukung seluruh status fase Opsi D (`syncing`, `resolving`, `verifying`, `pushing`, `deploying`, `building`, `success`, `conflict`, `error`) dan membaca `WEBHOOK_UPDATE_TOKEN` dari environment (tanpa hardcoded secret).
- `open-sse/providers/registry/cloudflare-ai.js`: Membersihkan duplikat `@cf/cloudflare/clairic` dan menyelaraskan `payloadShape: "fields"` untuk `@cf/cloudflare/clairic-flash`.

### File Service Host di VPS (`/home/vnot/utils/9router-updater/`)
- `webhook.py`: Orkestrator 2-tahap Opsi D dengan *thread lock* anti-eksekusi ganda.
- `ai_resolver.py`: Modul AI Auto-Resolve dengan *guardrails* dan validasi pasca-resolusi.
- `.env` *(mode `600`, di luar git)*: Menyimpan konfigurasi `AI_RESOLVER_MODEL=premium`, `AI_RESOLVER_URL`, `AI_RESOLVER_API_KEY`, dan `WEBHOOK_SECRET_TOKEN` (redacted).

---

## 4. Conclusion
Dengan Opsi D, notifikasi *update available* tetap dipertahankan, *surface* konflik di file UI inti berkurang >85%, konflik minor dapat diselesaikan otomatis oleh model `premium` dengan jaminan lulus *Docker build* di staging, dan repositori `vnot-programming/9router` menjadi *Single Source of Truth* bagi deployment VPS produksi.

**Last Updated:** 2026-12-14
