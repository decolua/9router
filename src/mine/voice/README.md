# Experimental Codex voice calls

This integration uses an **unofficial, undocumented backend**, not a supported OpenAI public API or the OpenAI Realtime API. It may change or stop working without notice; compatibility with a live account has not been verified. It can consume account quota. Enable **Experimental Codex voice** on the Endpoint page; it is disabled by default.

A valid 9Router API key is always required, including on loopback and when general API-key enforcement is disabled. Keep it on a trusted application server, not in browser code. These routes do not provide CORS headers. Forward offers and answers through your own authenticated backend, with appropriate authorization, origin and CSRF protections. Never log API keys, OAuth credentials, SDP, or transcripts.

**Network privacy:** The create and hangup control requests use the selected account's configured proxy where supported, and fail closed if a configured proxy cannot support the hangup. OAuth refresh is disabled for accounts with a configured proxy because the shared refresh path cannot enforce that proxy; an expired token may cause voice requests or hangup to fail until refreshed separately. However, the WebRTC microphone/audio stream goes **directly between the client and the upstream**, not through that account proxy. The SDP offer and answer may contain IP addresses and other network metadata; they are forwarded to the upstream and your application. Do not enable this feature if that is unacceptable.

## API

`POST /v1/live` accepts `application/json` with `sdp` (required SDP offer beginning `v=0`), optional `model` (`cx/voice` or `codex/voice`), `voice` (lowercase letters, default `cove`), `instructions` (up to 16000 characters), and `context` (up to 50 `{role, text}` items with roles `user` or `assistant`, 16000 total characters). Unknown fields are rejected; requests are limited to 256 KiB. On success it returns 201 with `{id, sdp, expires_at}` and a `Location` header. The client applies the SDP answer to its WebRTC connection.

`DELETE /v1/live/{id}` closes a call using the same API key that created it. Other keys and unknown IDs receive 404. Closing remains available when the feature is switched off. On upstream hangup failure the endpoint returns 502 and retains the entry for retry.

Two in-flight calls per process are allowed; creation attempts count. A timer attempts hangup after 300 seconds and retries failures, but hangup is **best effort**, not a guaranteed call-duration limit. Registry, ownership and timers are process-local: a restart loses existing calls, and separate workers or instances do not share state or enforce a global capacity. A DELETE routed to a different instance returns 404. Existing upstream calls may remain active after restart, failed hangup, or routing changes. Deploy only with these limitations understood; clients should also close their WebRTC peer connection.

Only eligible Codex OAuth accounts are selected. Free accounts are skipped when detectable; voice-specific 401/403/429 failures trigger account fallback and voice-scoped cooldown. Accounts using unsupported relay proxies are skipped because hangup cannot use them. Both control endpoints are fixed in the implementation; caller-provided upstream destinations are not accepted.
