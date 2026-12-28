**Date:** 2026-12-14
**Feature:** QwenCloud Regional MaaS (`sk-ws-`) + Image & Video Media Providers

# QwenCloud Media & Regional Proposal: Multi-Region Auth + Multimodal Image & Async Video Support

Fitur ini memperluas provider **QwenCloud** pada 9Router agar mendukung kunci API regional/workspace (`sk-ws-...` / *pay-as-you-go*) di samping kunci *Token Plan* (`sk-sp-...`), serta menghadirkan QwenCloud secara resmi di halaman **Media Providers → Image** (`qwen-image-3.0`, `z-image-turbo`, `wan2.7-image-pro`) dan **Media Providers → Video** (`happyhorse-1.1-t2v`).

## 1. The Problem
1. Provider `qwencloud` bawaan upstream sebelumnya hanya diarahkan ke endpoint `https://token-plan.maas.qwencloudapi.com` (khusus langganan `sk-sp-...`), sehingga kunci workspace/regional `sk-ws-...` ditolak `401 InvalidApiKey` saat ditambahkan atau diuji.
2. Provider `qwencloud` belum memiliki `imageConfig`, `videoConfig`, maupun adapter DashScope untuk generasi gambar (`multimodal-generation/generation`) dan video asinkron (`video-synthesis` + polling `/api/v1/tasks/{task_id}`), sehingga tidak muncul pada `/dashboard/media-providers/image` maupun `/dashboard/media-providers/video`.

## 2. The Solution
1. **Multi-Region Host Resolver (`open-sse/providers/qwencloudHost.js`):**
   - Mendukung 3 pilihan region pada modal Add API Key (`ap-southeast-1` Singapore MaaS sebagai default untuk `sk-ws-`, `token-plan` untuk `sk-sp-`, dan `dashscope-intl` untuk `dashscope-intl.aliyuncs.com`), lengkap dengan deteksi otomatis prefix kunci (`sk-sp-` → `token-plan`, lainnya → `ap-southeast-1`).
2. **Region-Aware Executor & Validation:**
   - `open-sse/executors/qwencloud.js` merutekan endpoint chat (`openai`, `claude`, `openai-responses`) sesuai host region.
   - `validate/route.js` dan `testUtils.js` memvalidasi API Key terhadap `${host}/compatible-mode/v1/models`.
3. **Image Adapter (`open-sse/handlers/imageProviders/qwencloud.js`):**
   - Menerjemahkan permintaan standar OpenAI `/v1/images/generations` ke endpoint DashScope `POST {host}/api/v1/services/aigc/multimodal-generation/generation` (termasuk konversi ukuran `1024x1024` → `1024*1024`, dukungan `2K`, `n`, `prompt_extend`, `enable_sequential`, dan gambar referensi), serta menormalisasi respons `output.choices[].message.content[].image` ke format OpenAI `{ created, data: [{ url, revised_prompt }] }`.
4. **Async Video Adapter (`open-sse/handlers/videoProviders/qwencloud.js`):**
   - Menerjemahkan `POST /v1/videos/generations` ke `POST {host}/api/v1/services/aigc/video-generation/video-synthesis` dengan header wajib `X-DashScope-Async: enable`, dan `GET /v1/videos/{task_id}` ke `GET {host}/api/v1/tasks/{task_id}`, lalu menormalisasi status (`PENDING`/`RUNNING` → `pending`, `SUCCEEDED` → `completed` dengan `video.url`, `FAILED` → `failed`).

---

## 3. General Implementation Guide

### File Baru
- `open-sse/providers/qwencloudHost.js`
- `open-sse/executors/qwencloud.js`
- `open-sse/handlers/imageProviders/qwencloud.js`
- `open-sse/handlers/videoProviders/qwencloud.js`

### File yang Dimodifikasi
- `open-sse/providers/registry/qwencloud.js`: Menambahkan `regions`, `defaultRegion`, `imageConfig`, `videoConfig`, serta 4 model media (`qwen-image-3.0`, `z-image-turbo`, `wan2.7-image-pro`, `happyhorse-1.1-t2v`).
- `open-sse/executors/index.js`: Registrasi `QwencloudExecutor`.
- `open-sse/handlers/imageProviders/index.js`: Registrasi image adapter `qwencloud`.
- `open-sse/handlers/videoProviders/index.js`: Registrasi video adapter `qwencloud`.
- `src/app/api/providers/validate/route.js` & `src/app/api/providers/[id]/test/testUtils.js`: Validasi & tes koneksi `qwencloud` berbasis `resolveQwencloudBaseHost`.

---

## 4. Conclusion
Pengguna kini dapat menambahkan API Key QwenCloud `sk-ws-...` (maupun `sk-sp-...` atau `dashscope-intl`) melalui halaman Providers, Media Providers → Image, dan Media Providers → Video, serta langsung mengakses model `qwen-image-3.0`, `z-image-turbo`, `wan2.7-image-pro`, dan `happyhorse-1.1-t2v` melalui API standar 9Router.

**Last Updated:** 2026-12-14
