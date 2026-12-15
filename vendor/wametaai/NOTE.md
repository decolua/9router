# wa-metaai sidecar (vendored)

The Go sidecar backing the `wameta` provider (Meta AI over WhatsApp, whatsmeow
bot-JID transport). Vendored because the Docker image builds it in: the binary
is compiled during `docker build` (golang stage) and dropped into the runner
image, where `src/lib/wameta/sidecar.js` finds it at `vendor/wametaai/wametaai`.

Source origin: github.com/amita-seal/wa-metaai (no license file upstream).
Local modifications: /admin/logout, /admin/pair/qr (PNG render), /admin/pair/code,
self-exit after 20s disconnected, imageMessage capture + placeholder-aware
collector (image generation), tool-call synthesis retained from upstream.
