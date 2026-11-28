# Unreleased

## Features
- **QwenWork**: add QwenWork (千问办公) on the Qoder COSY protocol — the public cloud (`qwenwork`, gateway.qwenwork.cn) and the enterprise flagship (`qwenwork-enterprise`). The public cloud signs with QwenWork's desktop client identity (ClientType 6, IDE 1.1.59), reads its quota from the account-context API, and has no PAT. The enterprise flagship asks for the company domain at sign-in (https-only, host-only input; bare IPs, ports, paths and `localhost`/`.local`/`.internal` names are refused), sends no `redirect_uri` on its device flow, and routes every runtime request — chat, model list, token refresh, usage — to that domain, so the enterprise's tokens never leave it; when its catalog service answers 503 the built-in model list (`flash`/`pro`/`qwen3.8-max-preview`) is served instead, and an expired device token refreshes through `/api/v1/deviceToken/refresh` instead of lapsing the account.
- **Qoder CN**: support the enterprise VPC edition (企业专属版) on the existing `qoder-cn` provider via an optional access domain. OAuth sign-in asks for the web access domain (`{instance}.vpc.qoder.com.cn`) before the device flow (blank keeps the public cloud byte-identical); PAT connections take it in the Add-Key modal. The VPC instance mirrors the public-cloud host split, so requests derive the service hosts from the access domain: the login page stays on the web host, device-flow poll / PAT job-token exchange / userinfo / quota usage go to `{instance}-openapi.vpc.qoder.com.cn`, and chat / model list / refresh / queue-status polls / image upload go to `{instance}-gateway.vpc.qoder.com.cn` — the enterprise's tokens never leave its own domains.

## Fixes
- **OAuth modal**: surface hard device-flow poll failures (`poll_failed`, e.g. an enterprise gateway answering 401, or `invalid_request`, e.g. a malformed enterprise domain) immediately instead of silently retrying until the 5-minute deadline, so a blocked endpoint shows its error rather than an endless "waiting for authorization".
- **Qoder CN VPC**: route enterprise requests by the access domain itself rather than the connection's provider/site, so live-chat credentials (which carry no provider) exchange PATs and read quota on `{instance}-openapi` and chat on `{instance}-gateway` instead of the session-gated web host; enforce the `.vpc.qoder.com.cn` namespace at sign-in and in the Add-Key modal (Check and Bulk included) so a mistyped domain can never receive enterprise tokens; keep same-email public-cloud and VPC connections distinct instead of overwriting one another; and classify a 403 userinfo probe as access-denied rather than valid.
- **Qoder CN VPC**: fix the quota tracker showing 0% for enterprise connections. The VPC quota API reports the organization grant under `orgResourcePackage.cap` (no `total`) and omits `userQuota` entirely, so read `cap` as the ceiling and route `qoder-cn` through the Qoder quota parser (which skips empty 0/0 buckets). An enterprise account now shows its real credit balance (e.g. 0 / 3000 credits · 100% remaining) with the plan's reset countdown instead of a spurious 0% row.
- **Qoder CN VPC**: enforce the `.vpc.qoder.com.cn` namespace server-side, not only in the modal. The validate, create, and edit (`PUT`) connection APIs reject an out-of-namespace or non-string `enterpriseHost` before any PAT is exchanged or persisted, and canonicalize a valid domain to a bare host that is then used for both validation and routing (so an `https://` input resolves the same way it was checked). The routing layer fails closed (throws) for a Qoder credential pointed at a non-namespace host instead of silently sending its token to an unrelated domain or the public cloud. Nested instance labels are refused; a PAT is never exchanged for a non-PAT site (QwenWork); QwenWork enterprise keeps its single-host routing unchanged.
- **QwenWork**: send the built-in COSY scene and business headers for both editions, resolve chat models from the site's `qwork` catalog, and fix enterprise OAuth registration, account naming and quota lookup. Show both editions together on the Providers page with the desktop app icon.
- **QwenWork Enterprise**: show the connected account's live model catalog on the provider detail page, using the static list when the live catalog is unavailable.
- **QwenWork Enterprise**: load the connected accounts' live model catalogs in the Combo model picker so models such as `qwwe/glm-5.3` can be added.
- **QwenWork Enterprise**: rename the provider to "QwenWork CN" and move its hardcoded Chinese UI strings (provider name, auth hint, `flash`/`pro` model labels, the enterprise-domain sign-in step shared with Qoder CN VPC, and the domain validation errors) onto English source literals translated by the runtime i18n maps, with zh-CN/zh-TW entries preserving the original Chinese wording — other locales now show English instead of Chinese.
- **QwenWork CN**: show the enterprise credit pool as an Organization row (the Qoder CN VPC convention) instead of Personal — the account-context's single quota is the organization grant (`plan.user_type: "enterprise"`), so it now files under the `organization` bucket and the empty Personal row disappears; personal public-cloud accounts keep Personal. Quota cards also show the connection's real displayName instead of the synthetic `qoder-user-<uuid>` dedup id (masked `qoder-us***`) when the upstream profile carries no email. The reset column stays N/A for enterprise: unlike Qoder's `expiresAt`, the enterprise envelope reports no reset date (`next_due_date: null`, empty `period`).
- **QwenWork CN**: show the Qoder-family catalog import button on both QwenWork provider pages (labelled "Fetch QwenWork Models"), not only qoder/qoder-cn — it resolves the live `qwork` catalog through the connection's own host and adds the missing models as custom entries, stripping the `qwenwork-enterprise/` / `qwenwork/` ID prefix like the Qoder paths do.
- **QwenWork Enterprise**: rename the enterprise flagship's display name from "QwenWork CN" to "QwenWork Enterprise" (zh: "QwenWork 企业版") — QwenWork has no international edition, so a region suffix would imply a split that does not exist; the edition name matches the upstream plan (`plan.name: "Enterprise"`), the provider id and the `qwwe` alias. Provider ids, aliases and stored connections are unchanged.
- **CodeBuddy CN**: preserve system prompt content instead of rewriting it; keep normalizing the `developer` role to `system`.

# v0.6.3 (2026-12-15)

## Features
- **Token Saver**: replace the single custom prompt with named presets that each hold a system prompt and example user/assistant conversations, managed and validated from the dashboard; the active preset's examples are prepended before the original messages across Messages, Responses, Chat Completions, Gemini, Kiro and Command Code request shapes (skipped when a conversation starts with tool output), and legacy single-prompt settings stay compatible.
- **Claude**: add a Compact Model option to the Claude Code CLI setup — compaction requests marked by Claude Code route to that model, the gateway validates it and enforces API key access for both the chat and compact targets, strips the private header before forwarding, and restores the previous Claude settings when the option is cleared.
- **API keys**: simplify the endpoint key editor — one pause/resume switch per key, a model-scope summary in the key list that opens the editor, and model access, usage limits and expiry saved together in one dialog with only changed fields sent; the model picker opens as a nested dialog so the editor keeps its state. (thanks @miqonee, #6114)

## Fixes
- **Dashboard rendering**: drop the full-screen ambient layer — three viewport-sized `blur(72px)` blobs with `will-change: transform` plus a `soft-light` noise overlay kept the GPU process busy on every page (hundreds of percent, under 10 FPS while moving the mouse) even when idle and with reduced motion/transparency; the static stage gradients remain, the poster-light layer stops animating, and `prefers-reduced-transparency` flattens its blend pass. (thanks @jerviscui, #6095)
- **Dashboard loading**: ship a subset Material Symbols icon font instead of the full 3.8 MB font, defer Google Analytics until the browser is idle, keep provider registry data out of lightweight config imports, import the dashboard layout directly, stop preloading Usage charts on every dashboard page, and skip runtime i18n DOM scanning on English while caching locale files.
- **Usage performance**: simplify topology effects and particle count with reduced-motion support, batch live SSE updates so period tables/charts recompute only when their data changes, share one relative-time clock, and isolate the Quota auto-refresh countdown.
- **Dashboard visuals**: replace the animated landing background with static gradients, remove the navigation backdrop blur, drop the scrim backdrop blur and use a fade for modals, and remove the full-viewport light-theme blend layer.
- **Usage**: sync live topology connections with chat requests — track concurrent requests independently, publish activity separately from batched usage stats, clear a connection as soon as its stream reaches a terminal event without dropping long-running streams, and keep in-flight requests alive with a 15-minute idle timeout.
- **Usage**: keep provider topology nodes and edges visible during live activity updates — persist the node dimensions React Flow reports and force a DOM re-measure for any node still unmeasured after 250 ms. (thanks @minhtan143, #6092)
- **Usage**: sort grouped rows by their displayed totals (cost, tokens, requests, last used) instead of the first detail row, sort the grouping column by its displayed name, and sort the Costs view Input and Output headers by the allocated cost fields. (thanks @kalaso, #6103)
- **Models**: when every active API key is restricted, model tests select a key whose allow list matches the requested model (including the chat context marker), and test errors show under compatible-provider model rows. (thanks @mj10612, #6109)
- **Providers**: count OAuth connections on API Key provider cards for dual-auth providers such as OpenDesign Go and OpenCode Go/Zen so card stats, status filters and toggles match the detail page. (thanks @hafizhlf, #6112)
- **Command Code**: send CLI version 1.96.1 in the `x-command-code-version` identity header so requests pass the upstream version gate. (thanks @shroomgaze, #6107)
  
# v0.6.2 (2026-12-13)

## Features
- **Cursor**: route AgentService streams through the configured HTTP proxy, support IDE session import on macOS and refresh eligible sessions automatically. Add Grok 4.7, 4.6, 4.5, 4 and 3, plus Grok Composer 2.5 and 2.
- **Codex**: add GPT 6.3 Astra (`gpt-6.3-astra`) and its extended-context variant (`gpt-6.3-astra[1m]`), and update the Codex client version to 0.177.1 for model access.
- **ChatGPT**: add a preview provider (`cgt`) for ChatGPT plans, separate from Codex and ChatGPT Web, with browser sign-in and one automatic retry if authorization fails with `invalid_grant`.
- **Google AI Plan**: show the shared monthly allowance in Usage, including remaining quota and reset times for supported models.
- **OpenDesign Go**: add device-code sign-in alongside API keys and let users enter a Control Key and Workspace ID directly on the quota card.
- **MiniMax (China)**: add `MiniMax-M3.1-Flash`.

## Fixes
- **Codex**: keep queued requests eligible for failover for up to four minutes so an overload after a long wait no longer produces an empty HTTP 200 response.
- **Pricing**: add rates for GPT 6.3 Astra and correct zero-cost estimates for GPT 6.2 Astra and Sol, including the pricing tier above 272K input tokens.
- **Google AI Plan**: handle sign-in callbacks on the server, avoid repeated consent prompts and show authorization errors instead of a success page. An unsupported per-user quota check no longer marks a valid connection as failed.
- **Antigravity**: request a Cloud Code project when an account has none and use the returned project ID to avoid first-use 403 errors.
- **Kimi**: validate and route Moonshot Platform API keys through `api.moonshot.ai` instead of the Kimi Code endpoint, which rejected them with 401.
- **Kiro**: translate OpenAI reasoning effort into a thinking budget for Claude models while preserving explicit Kiro settings and native GPT reasoning options.
- **Ollama**: preserve accented text, CJK characters and emoji when a UTF-8 character spans two streaming chunks.
- **Cursor**: report AgentService authentication errors instead of returning an empty reply.
- **Dashboard**: remove the empty column from CLI tool cards, align sidebar spacing, simplify the total cost display and hide pagination on single-page quota lists.

# v0.6.1 (2026-12-11)

## Features
- **Google AI Plan**: add the `google-ai-plan` (`gaip`) OAuth provider that serves Gemini 4 and Flash-Lite from a Google AI Ultra allowance through Gemini Interactions — PKCE + OIDC sign-in with a per-sign-in DPoP key bound to the refresh token, Gemini-shaped routing with thought signatures replayed across turns, a billing fence that sends only the plan bearer, Google's 429/403 error matrix, and a dashboard Test that probes the plan quota.
- **OpenCode Go / Zen**: add OpenCode Console sign-in (device code) as a second auth mode next to API keys; tokens refresh through the Console and the access token is used as the inference bearer.
- **MiniMax**: discover models live from the OpenAI and Anthropic model endpoints (cached 10 minutes per connection, static list as fallback), publish them in `/v1/models` with MiniMax's own output limits, and add MiniMax-M4 (1M context, 262144 output) plus M3.1 Flash to the API-key catalogs.
- **API keys**: per-key usage limits in USD or tokens per period (daily/weekly/monthly) and optional expiry — `/v1` answers `401 key_expired` / `429 quota_exceeded` with `x-should-retry: false`; edit a key's name and note, and see a usage meter on each key row.
- **TTS**: add Eleven v4 Turbo and Fish Audio Drama 3, and accept the voice from the request body.
- **Dashboard**: liquid-glass restyle across usage, endpoint, provider, combo, quota and CLI tool screens with polished mobile layouts; provider status filter moved into the header; clear button on inputs; new connections prefilled with the next free `<provider> <n>` name; toggle media provider connections from their cards.
- **i18n**: translate the Combos and Token Saver pages (vi, zh-CN, id, th), including placeholders, titles and aria labels.

## Fixes
- **Auth**: release a 429 lock as soon as a fresh usage read shows quota is back (reset or bought outside 9Router), and run Claude/Codex lock probes in the background while another account serves; 401/403 and soft failures keep the lock.
- **Claude**: probe the live OAuth usage endpoint to clear locks reset in claude.ai or Claude Code (at most once per connection every 5 minutes), and clear model locks after the dashboard reset consumes a grant.
- **Token Saver**: keep the Claude Code identity block first on single-block system prompts so OAuth-backed Anthropic nodes stop 429-locking Opus/Sonnet.
- **Codex**: hold the Responses handshake through `response.metadata` so an in-stream overload fails over or returns a real 503 instead of an empty 200; strip regex lookahead/lookbehind from tool schema `pattern` that Codex rejects.
- **Responses**: time out stalled upstream SSE while buffering a JSON reply and return a routable 504 so combos fall back (default 120s, `RESPONSES_JSON_IDLE_TIMEOUT_MS`).
- **OpenRouter**: route TTS through `/api/v1/audio/speech` and return the binary audio with the upstream content type.
- **OpenCode Go**: omit `stop` when forwarding requests to Muse Ember 1.1 Free so the upstream accepts clients that send stop sequences.
- **Headroom**: resolve the pipx venv before probing so extras detection and install target the right Python, and handle paths with spaces.
- **Security**: bump node-forge, dompurify, ws, cross-spawn and minimatch to patched versions; `npm audit` is clean for root and CLI.

# v0.5.131 (2026-12-09)

## Features
- **Claude**: ride the Claude Code TLS wire to first-party Anthropic — replay the captured ClientHello and handshake through wreq-js and write request headers in Claude Code's order and casing, falling back to the native path while wreq-js loads or when a TLS-inspecting proxy makes the handshake fail; bump wreq-js to 3.3.0 and reinstall a runtime copy below the declared floor instead of importing it.
- **xAI**: add Grok speech synthesis and file transcription.
- **Search**: add the Desearch web search provider.

## Fixes
- **Claude**: keep signed thinking across turns and signature format changes — recognise the CAIS/CAQS envelope, stop dropping signed-but-textless blocks Anthropic accepts, remember signatures issued through the gateway so a future format replays without a code change, keep signed thinking server-side for clients that only receive reasoning text, and resend once without restored blocks when Anthropic rejects them.
- **OpenDesign Go**: lift the chat-lane reasoning alias so `delta.reasoning` reaches OpenAI-shaped clients as thinking, matching the Responses lane.
- **Codex**: strip the unsupported `uniqueItems` tool schema keyword on dispatch; return image token usage in JSON, the final streaming done event and binary response headers.
- **Muse Web**: seed `__Host-` cookies host-only so Chrome stops rejecting the whole `addCookies()` batch with "Invalid cookie fields".
- **Mistral**: route Vibe-scoped keys through `metadata.call_source = "vibe_code"` so requests bill against `vibe_budget` instead of failing with HTTP 402 once `api_budget` is exhausted.
- **Tailscale**: probe the daemon with `execFileSync` so pgrep no longer matches its own `/bin/sh` wrapper on dash systems, restoring Enable and the watchdog.
- **TTS**: fall back to `ttsConfig.models` and forward the body voice for config-driven providers such as Fish Audio, and clear the unavailable account state after a successful speech request.
- **STT**: use the Gemini Live `BidiGenerateContent` wire protocol for audio uploads — stream PCM as `realtimeInput.audio`, wait for the `setupComplete` ack, close with `audioStreamEnd`, and register `gemini-3.5-transcribe-live` with TEXT response modality.
- **HuggingFace**: send fal's own JSON through the Inference Providers router for `fal-ai` paths while self-hosted endpoints keep the legacy `{ inputs }` payload and binary reply.
- **Kiro**: send `TokenType` in catalog refresh for API-key and external-IdP credentials so the live catalog populates instead of falling back to the static one.
- **Capabilities**: GLM-5.4 accepts image, video and document input; honor the capabilities a user declares for a custom model by reading the `customModels` kv scope server-side and applying only explicit booleans.
- **Models**: show registered custom models in typed pickers by filtering the catalog and registrations by the requested kind before deduplicating.
- **Fallback**: back off on provider quota wording the rules table missed — `rate_limit_exceeded`, tokens/requests per minute and "exceeded your current quota" now lock the model and skip the throttled member instead of retrying it for the whole quota window.
- **Proxy**: cap keep-alive and replay stale sockets on the proxy dispatcher.

# v0.5.128 (2026-12-05)

## Features
- **RTK**: add pytest and `go test -json` filters that keep failures verbatim (whole FAILURES/ERRORS section, every line of a failed test, package and build errors) while dropping passing output; normalize ANSI/OSC, carriage-return redraws and trailing blanks upstream-style, and exempt Read/read_file/view results so a later Edit still matches the bytes on disk.
- **Dashboard**: add Reconnect to an OAuth connection — rerun the provider login and write the new tokens onto the same row, keeping id, name, priority, settings and clearing stale errors and locks.
- **OpenCode Go**: register `jev-1.14` as a System One model and route `/v1/systemone` through the Go lane.

## Fixes
- **Claude**: keep one device and account uuid per connection — the uuid read from the OAuth profile, cached 12 hours — so a token refresh no longer looks like a new machine, and UA, entrypoint and billing stay identical.
- **Claude**: add the Claude Code identity line for other clients, keep native tool names unsuffixed, and close empty tool calls with `"{}"`.
- **Claude**: drop what Anthropic 400s on — forced `tool_choice` with thinking, `top_k`, invalid `top_p` — falling back to `auto` where thinking cannot be disabled.
- **Claude**: advertise 2.1.337 and its measured betas, keep `Accept: application/json` while streaming, and lock a unified 429 only for its real reset window.
- **Pricing**: bill Claude at its published rates (Sonnet 5.5 cache reads, Fable 5.1, Opus 5/4.8/4.7, Mythos 5.x), bill 1-hour cache writes at 2x input, apply the long-context tier, and keep models.dev costs in the daily catalog sync.
- **Command Code**: seed `zai-org/GLM-5.4` so `/api/models` and the Combo selector list it, and advertise the enforced 200K output cap instead of 384K on the generic fallback.
- **NVIDIA NIM**: coerce string-typed numeric schema constraints so tools no longer return an empty completion, drop `thinking` for minimax, and add `minimax-m3.1-flash` with the OpenAI thinking format.
- **Antigravity**: mirror native request identity (`trajectory_id`, step labels, Claude tool-result turns), bound upstream 429 re-sends and answer an identical refused body locally, preserve inline text attachments with their charset, restore persisted Gemini tool signatures, and strip Claude Code/Codex/ZCode identity lines that trigger fake 429s.
- **Codex**: hold the Responses handshake so a startup overload can rotate accounts before the stream is committed, and probe the usage endpoint to clear locks reset outside 9Router.
- **Kiro**: treat `auto` as vision-capable, resolve provider aliases in the capacity adapter, and catch network/parse errors in `refreshKiroToken` instead of returning an empty 500.
- **Gemini**: walk schema nodes and property maps separately so a parameter named `required`, `items` or `properties` is no longer dropped, and keep only fields the proto defines.
- **Stream**: exempt Ollama's native NDJSON streaming from the non-SSE guard, so `ollama.com/api/chat` streams again while HTML error pages stay blocked.
- **TLS**: default to `X25519:P-256:P-384` so networks that reset the PQ-hybrid ClientHello still connect; `NINEROUTER_TLS_ECDH_CURVE` still wins.
- **Azure**: add opt-in deployment pools — publish every active deployment in `/v1/models` and route a request to the connection that serves it.
- **CodeBuddy**: emit exactly one `[DONE]` and normalize finish reasons without inventing success after an upstream error.
- **MiniMax**: configure the response-header timeout for both Code regions and surface a connect timeout as a timeout, not a client abort.
- **Models**: publish context and output limits for custom catalog gateways, recognize hyphenated GLM ids, and bump the catalog schema so the next sync repopulates them.
- **Quota**: classify unreported Ollama Cloud limits as unknown, exclude them from bulk enable/disable, and keep undated accounts in order when sorting by reset time.
- **Search**: let the deployment-configured SearXNG endpoint (loopback or private network) pass the SSRF guard while client-supplied URLs and redirects stay re-validated.
- **Web Fetch**: move Firecrawl scraping to v2 and reject the unsupported plain-text format locally.
- **Zed**: require the PKCS#1 v1.5 fallback to yield 16+ printable ASCII characters, so random bytes are no longer accepted as an access token.
- **CLI**: default Claude Code Sonnet to `claude-sonnet-5-5` ahead of the 4.5 retirement.
- **Dashboard**: persist the chosen language in the browser and fall back to the cookie, then English.
- **Build**: re-export `getCodexUsage` so the CLI build resolves the import used by Codex quota recovery.

# v0.5.123 (2026-11-22)

## Features
- **Antigravity**: add Gemini 4 Hydrogen in low/medium/high/xhigh tiers plus a bare alias resolving to high, and track the tiers in the usage quota list; run CONTINUATION hops so a `max_tokens` above 64K can reach 1M output in one turn. Hydrogen is the only Gemini 4 model with an xhigh thinking level, so `xhigh` is advertised for Hydrogen only and downgrades to `high` on Carbon/Argon.
- **Antigravity**: lead every generation request with the official 2.33.0 agent identity inside `systemInstruction`, keeping the client's own prompt after it and skipping the block when the prompt already carries it, so AG MITM traffic is not duplicated.
- **Kiro**: fall back to CreateResponse (`/v1/responses`) when `/generateAssistantResponse` answers 429 `USER_REQUEST_RATE_EXCEEDED` — conversation state, tool results, images, tool specs and thinking config are converted, and both streaming and non-streaming clients keep working (`NINEROUTER_KIRO_CREATE_RESPONSE=auto|always|off`). The bearer token only follows the connection region when it is a Kiro-served runtime region.
- **OpenDesign Go / DeepRelay**: add OpenDesign Go (OpenAI, Anthropic and Responses lanes over one `sk-amr` key, credits parsed as BigInt, quota read through a control key that is stripped from API responses) and DeepRelay (wallet balance, hourly burn rate and best-effort spend history) with quota tracking; Synthetic quota now also reports the subscription, hourly search and weekly pool from `/v2/quotas`.
- **Codex**: add GPT 6.2 Sol and Astra with their `[1m]` variants.
- **ElevenLabs**: offer the current TTS models (v4, v4_turbo, flash v2/v2.5, multilingual v2, v3) and `scribe_v3` for STT, load the TTS list live from `/v1/models` with a 24h per-key cache, honor the OpenAI-style `voice` field, and pass `response_format`, `language`, `voice_settings`, `seed`, text normalization and pronunciation dictionaries through. ElevenLabs 400/404/422 answers stay request-scoped instead of locking the account.
- **NVIDIA NIM**: register the 8 live embedding models and support `input_type` (`query`/`passage`) for the asymmetric ones, with a dashboard select rendered only for models that declare it.
- **Token Saver**: add the REA allow prompt toggle — strips the built-in security-policy paragraphs from CLI system prompts and appends shared REA guidance for every wire format (claude/openai/responses/gemini/kiro); fail-open, idempotent and off by default.

## Fixes
- **Kiro**: identify as Kiro IDE 1.4.154 on inference, token refresh, model catalog, usage, profile lookup and API-key validation — Kiro's client-version gate rejected the old `kiro-ide/1.0.0` / `KiroIDE-0.10.32` identities with "This version of Kiro is no longer supported" (#5613). All callers now share one identity builder, so they cannot drift apart again.
- **Antigravity**: correct the model ids and thinking tiers — Carbon, Argon and Hydrogen default to high and Claude 5.5 to medium, Sonnet/Opus 5.5 gain their `max` tiers, the Gemini 4 Neon family is added, and quota lookups, MITM slots and CLI menus follow the new ids.
- **Antigravity**: align the client identity with the live Hub (2.33.0) and keep the incoming User-Agent shape, so `antigravity/hub/<version>` keeps its `hub/` segment and platform suffix; streaming calls carry `Accept: text/event-stream` again.
- **Antigravity**: stop the fake 429s — remove the seven Hermes Agent prompt lines and rewrite the OpenClaw header that make the backend answer a request-scoped 429 with quota available, classify a bare 429 as a request-scoped 400 instead of quota exhaustion, read upstream error bodies once on the DNS-bypass path, and retry a refused prompt with its system text moved into the first user turn.
- **Antigravity**: resolve the dashboard model list from the per-account `v1internal:fetchAvailableModels` catalog with the Hub fingerprint headers, falling back to the static registry rows.
- **Cloudflare AI**: drop the Workers AI models retired on 2026-11-20 (HTTP 410) plus the ids that never existed in the live catalog, and add the recommended replacements (`deepseek-v4.1-flash-1017`, `gemma-4-26b-a4b-it`, `qwen3.8-27b`, `glm-5.3`, `gpt-oss-120b/20b`, `llama-4-scout-17b-16e-instruct`); add the `clef`, `clef-omni` and `clairic` System One models with a custom `upstreamModelId`.
- **System One**: unwrap Cloudflare's `result` envelope so answers reach clients and usage is recorded for Cloudflare models.
- **Translator**: strip the per-turn `x-anthropic-billing-header` line from system text before it is merged into the cached Claude prompt, so a session's prompt cache is no longer split in two (#5739).
- **Alibaba Token Plan**: add claude/openai transports for `alitp-intl` and `qwencloud` to skip translation, handle the cache accounting pattern in `mergeUsage`, canonicalize usage in `formatDoneLine`, and add 10 models (`qwen4-max`, `glm-5.3`, the deepseek variants) with provider-specific capabilities.
- **NVIDIA NIM**: advertise tools and the 1M window for hosted Nemotron 3 Ultra, which accepts a 1M prompt and completes tool-calling rounds.
- **Kimi**: recognize the `k3.1-pro` and `k3.1-pro-highspeed` Code ids with the K3.1 Pro profile (1,048,576 context, 131,072 output, thinking, vision and video input).
- **Mistral**: emit a string `text_delta` for array content chunks and route thinking parts to `thinking_delta`, so Claude-format clients stop receiving arrays and leaked reasoning; advertise the 1M window for the native Large 4 ids.
- **OpenCode Go**: send `x-opencode-session` on the key-validation probe, derived from the key with SHA-256 and never logged, so wrong keys no longer look valid.
- **Qoder**: sign image uploads over the ASCII multipart length while the body-integrity headers keep describing the binary body, so uploads no longer return 403.
- **Models**: strip a trailing thinking-level override like `(max)` from combo seats before the capability lookup, and add the missing OpenCode free models with a live resolver for their catalog windows.
- **Usage**: format billion and trillion token counts with K/M/B/T units and boundary promotion, so labels no longer overflow the chart axis (#5670).
- **Proxy Pools**: upload the Cloudflare worker as a hand-built multipart body with an explicit boundary and Content-Type, instead of a `FormData` the patched fetch serialized as `[object FormData]` (415); add the missing id on the status filter select.
- **CLI Tools**: configure Pi model input, reasoning and thinking-level maps from `/api/models` caps while leaving unsupported levels unset; offer commandcode and claude live catalogs in the Combo and CLI-tool pickers from one shared provider list.
- **i18n**: translate the leftover Vietnamese quota labels, status messages and auth hints to English.

# v0.5.119 (2026-11-11)

## Features
- **Synthetic**: add Synthetic (`syn`) — OpenAI-compatible upstream on `api.synthetic.new` with the always-on `hf:` models as a static fallback, model passthrough, live model discovery, and a usage tracker reading `GET /v2/quotas`
- **Claude**: add Claude Fable 5.2 ($8/$40) as the Fable flagship and `claude-haiku-5-5` ($0.10/$0.50, 1M/128K); the advertised Claude Code version now auto-tracks the latest npm release (floor 2.1.322, pin with `CLAUDE_CLI_VERSION`), and the dashboard lists live models through the OAuth bearer
- **Antigravity**: add Gemini 4 Carbon in low/medium/high tiers plus a bare alias resolving to medium, and track the tiers in the usage quota list
- **CommandCode**: add `google/gemini-4-carbon` and `claude-fable-5-2`, and resolve the model list from the CLI's live catalog (`GET /provider/v1/models?view=client`) in the dashboard and `GET /v1/models`
- **ClinePass**: add a quota tracker mapping the five-hour/weekly/monthly plan windows into the usage-limits dashboard
- **Proxy Pools**: All/Enabled/Disabled status filter and Shift+click range selection; bulk actions and Select All now target only visible rows
- **Models**: `/v1/models` publishes `thinking_levels`, and opencode settings derive the effort variants from the same source

## Fixes
- **Transport**: keep undici on 7.30.2 — undici 8 requires Node 22.19+, so 0.5.116 crashed every outbound `fetch` on older runtimes (`createZstdDecompress.bind` is undefined below Node 22.15). 7.30.2 carries the same security fixes and the stale-socket/happy-eyeballs transport work.
- **Node floor**: declare `engines.node >= 20.18.1` in both packages (the root manifest had none, the CLI claimed `>=18`).
- **SenseNova**: add `sensenova-intl` provider on `token.sensenova.ai` for international keys (the `.cn` host returns 401 Forbidden for them)
- **Claude**: retire Fable 5.1 from the claude, GitHub Copilot and OpenCode Zen catalogs now that 5.2 replaces it; the capabilities and pricing rows stay so an existing `claude-fable-5-1` config still translates and bills correctly
- **Claude**: rename `tool_reference` blocks when cloaking tools, so tool search stays enabled instead of 400-ing and resending every definition each turn
- **Pricing**: bill gemini-4 models at their real rate ($2/$10 instead of the generic `gemini-*` $0.50/$3.00) across commandcode, antigravity and vertex ids
- **Stream**: emit a single framed `[DONE]` sentinel in passthrough streams instead of `data: [DONE]data: [DONE]` (strict SSE clients errored out)
- **OpenCode**: keep the selected Proxy Pool on the wreq-js transport, with the session cache keyed by proxy so rotation takes effect; retry the free-lane "overloaded" 429 with backoff and drop rejected session ids
- **Qoder**: keep catalog entries marked `enable:false` (still usable in the IDE) and sync upstream display names
- **Codex Image**: send GPT Image edits to the native `images/edits` endpoint, and fall back to `gpt-5.6-terra` when the account rejects `gpt-6-sol` before it locks the model
- **Codex**: advertise Codex CLI 0.167.1 — the backend rejects `0.159.0` identities with 400
- **STT**: build multipart bodies with undici's `FormData` so fetch serializes the file and model fields instead of sending `[object FormData]`
- **Muse Web**: accept Cookie-Editor JSON exports for credentials, normalized on read
- **Fal**: validate new API keys through the model catalog instead of failing with "Provider validation not supported"
- **NVIDIA NIM**: strip the params NIM 400s on, enable `dropClientMetadata`, cap the connect timeout, add the current catalogue, and cool down degraded clusters for 15m
- **Compatibility**: advertise zstd only when the runtime can decode it (Node < 22.15 returns raw compressed bytes)
- **Translator**: always emit `tool_result.is_error` for the Zed Anthropic wire, which 400s without it
- **Translator**: show SearXNG in the combo Web Search model picker by deriving the no-auth list from the full registry
- **Antigravity**: drop `~optional` from tool schemas (400 Unknown name)
- **Quota**: catch a Claude reset missed between auto-ping ticks and retry it after the failure cooldown
- **Routing**: route bare `claude-*` ids to Claude OAuth when no anthropic connection is active
- **Usage**: display Claude `output_tokens` in request details instead of 0
- **Synthetic**: validate keys through `/v2/quotas` (the public `/openai/v1/models` answers 200 for any Bearer value, so a revoked key was stored as valid) and route the Test button through `validateUrl` instead of answering "Provider test not supported"
- **Xiaomi Token Plan**: replace the retired catalog (`mimo-v2.5-pro/flash`, `mimo-v2-pro`, `mimo-v2-omni`, `mimo-v2-tts` and the `mimo-v2.5-pro-claude` alias) with `mimo-v2.6-pro`, `mimo-v2.6-flash`, `mimo-v2.5-asr` and the three TTS variants, whose ids resolve upstream
- **Usage**: show usage for a MiniMax Code desktop lease connection (`authType: "mcode-lease"`) in Provider Limits and the usage route, and forward `authType` through the dispatch so lease mode is detected instead of answering "Usage API not implemented"
- **Dashboard**: replace the custom model capability toggle with an explicit Model type selector (Chat / LLM by default) — enabling Speech to text no longer flips a chat model to STT and drops it from Available Models (#5602)
- **UI**: link explicit input ids to their labels

# v0.5.116 (2026-11-08)

## Features
- **CommandCode**: align data bridge with official CLI v1.88.5 and add credential auto-import
- **Antigravity**: track and display a separate Gemini 4 Argon weekly/session quota
- **Codex Image**: add GPT Image 2.6 models (`gpt-image-2.6-flare`, `gpt-image-2.6-sunburst`)
- **SenseNova**: add `sensenova-6.8-flash` and `glm-5.3`

## Fixes
- **Transport**: claude provider survives DPI-shaped networks (happy-eyeballs, undici 8, configurable TLS curve)
- **Lazy Runtime**: fix lost named exports when loading CJS deps from the runtime dir
- **OpenCode Go**: send Claude reasoning on the Messages transport
- **Codex Image**: use native OAuth image generation safely
- **Thinking**: keep thinking config on OpenAI tool-result turns (#5171)
- **OpenCode Free**: alias "terminal" tool names the free tier 429-rejects (#5319)
- **TTS**: list public voices without dashboard self-fetch auth (#1551)
- **Translator**: retain Claude cache markers for DashScope targets (#2069)
- **CLI**: launcher startup ~2.5x faster via PID-file process handling
- **Gemini**: send concrete MIME for remote images instead of `image/*`
- **Translator**: keep all Gemini tool results and follow-up parts (#2393)
- **Codex Image**: drop `reasoning.effort` on tool requests, surface real upstream errors
- **CLI**: ship `deepseek-pow-hash.js` next to the PoW worker (#5460)
- **Web Fetch**: forward the selected output format to Jina and Tavily (#2239)
- **Kiro**: stop splicing unserved regions into service hostnames; add `KIRO_INTEGRITY_GATE=off`
- **Thinking**: preserve explicit DeepSeek thinking budgets on compat nodes (#5108)
- **Tray**: report a tray that never started instead of claiming success
- **Fetch**: stop reusing dead keep-alive sockets silently dropped by upstream edges
- **CodeBuddy**: preserve client system prompts and sanitize CLI agent identity (intl WAF)
- **OpenCode Go**: use current inference endpoints (`/zen/go/v1` retired)
- **CLI Tools**: Add All Active Models now includes no-auth, alias and custom models (#5449)
- **Runtime**: pass `--global=false` so npm hooks can't create stray global installs (#5443)
- **Dedupe**: drop `tool_reference` blocks naming tools stripped by MCP dedupe (z.ai 400)

# v0.5.112 (2026-10-28)

## Features
- **MiniMax Code**: add lease auth mode that rides the desktop app's sign-in through a named-pipe/unix-socket broker (length-prefixed JSON protocol, broker-owned token refresh — no refresh token held locally since MiniMax tokens are single-use), with a dashboard lease button and usage attribution
- **Nace Drex**: add the `nace` provider to the System One lane with `drex`, `drex-v2.0` and `drex-max`
- **CommandCode**: align request headers with the official CLI 1.88.0 through a shared `commandCodeHeaders` service
- **Codex**: add `gpt-6.1-terra` (responses-lite lane, GPT-6-Lite thinking levels)

## Fixes
- **NVIDIA NIM**: normalize assistant `reasoning` aliases to `reasoning_content` before forwarding, avoiding NIM's duplicate-field 400 when clients send both.
- **Lazy Runtime**: make the on-demand wreq-js/playwright-core installer work inside published builds — fetch `createRequire` at runtime instead of the bundler-stubbed static import, mark the runtime-dir `import()` calls `webpackIgnore` so file URLs are not captured as bundle chunks, anchor npm to the runtime dir with a minimal `package.json`, and wipe + reinstall once when npm exits 0 on a partially-extracted package (#5245)
- **Docker**: bake `wreq-js` and `playwright-core` into the runner image's `node_modules` (builder-stage isolated install) so OpenCode Free resolves without runtime downloads (#5245)
- **Chat**: surface upstream SSE `error` frames in non-streaming responses — answer with the upstream status (4xx/5xx) and message instead of swallowing them into a generic 502
- **Translator**: enforce Gemini protobuf type predicates on schema `items` and `properties` instead of forwarding shapes the upstream would silently mistype
- **Providers**: keep full `LLM|id|secret` (Muse) key strings opaque in bulk-add instead of splitting on the first pipe into name/key, auto-naming them LLM 1, LLM 2, …
- **DeepSeek**: replace the vendored PoW hash implementation with a noble-hashes keccak port (DeepSeekHashV1, SHA3-256 with round 0 skipped), shrinking `deepseek-pow-hash.js` by ~430 lines
- **GitHub Copilot**: apply Claude 5.5 thinking rules to Copilot's dotted model ids (`claude-opus-5.5*`, `claude-sonnet-5.5`) and make `claude-haiku-5.5` adaptive-only on its Anthropic-native shim, whose budget-shaped thinking comes back 400

# v0.5.111 (2026-10-26)

## Features
- **Ollama**: add `ollama-local` TTS provider serving the Phonon family (15 tags, 38 preset voices), normalizing the requested format to wav/pcm, falling back to an installed tag and the `default` voice, and wrapping raw PCM in a WAV header so the dashboard can preview it
- **Ollama**: add `ollama-local` embedding adapter for `/v1/embeddings`, normalizing a saved host that carries a `/v1` or `/v1/embeddings` suffix and sending a bearer token only when an API key is configured; catalog the 14 embedding model families with their dimensions
- **Providers**: add Runcrate (`rc`) — OpenAI-compatible upstream serving DeepSeek, GLM, Qwen and gpt-oss models, validated through `GET /api/v1/billing/balance` because the public `/v1/models` answers 200 for any key
- **CommandCode**: add Kimi K3.1 Pro to the catalog with the upstream id kept verbatim, riding the existing NDJSON `/alpha/generate` lane
- **OpenCode Go**: add Kimi K3.1 Pro on the chat lane with vision/video input, 1,048,576 context, 131,072 max output and dedicated K3 pricing

## Fixes
- **CLI Tools**: stop the Pi card from resetting every `contextWindow`/`maxTokens` in `~/.pi/agent/models.json` on Apply, add per-model context-window and max-output selectors, and sanitize corrupt cap values instead of writing them back
- **CLI Tools**: treat `name === id` as unset on Apply so a hand-edited Pi model label is no longer overwritten
- **OpenCode**: normalize a caller tool that collides with the OpenCode fingerprint in place (keeping the caller's name and adopting the fingerprint schema) instead of aliasing it to `<name>_client` and restoring it on the response (#4971, #5011)
- **OpenCode Free**: restore the free tier by sending the TLS ClientHello the upstream accepts (via optional `wreq-js`, fail-open to native fetch), minting session ids from the current time instead of a sha256 digest, and always pairing the CLI `<env>` system marker with a declared tool list
- **OpenCode Free**: cap the published context window of `oc/deepseek-v4.1-flash-free` at 330k so clients compact before the backend's limit (#5097)
- **Translator**: convert `image_url` parts inside `role:"tool"` messages to Claude image blocks instead of forwarding them verbatim and failing with a 400 (#5125)
- **Headroom**: compress only text leaves and copy them back into the original fields, preserving native Claude documents, tool-use ids/inputs, tool results, signed thinking, citations and cache controls (#4670)
- **DeepSeek**: send `deepseek-flash` upstream for `deepseek-v4.1-flash`, whose catalog id the API rejects (#4940)
- **Claude**: keep adaptive thinking for Haiku 5.5 and downgrade to `enabled/10000` only below major version 5 (#5183)
- **Thinking**: keep `reasoning_effort: max` for GPT-5.6 / GPT-6 served through OpenAI Compatible nodes instead of clamping it to `xhigh` (#5186)
- **Codex Image**: drive the `image_generation` tool call from `gpt-6-sol` instead of the legacy `gpt-5.6-terra` host, and add `cx/gpt-6-sol-image`; drop the `gpt-5.6-{sol,terra,luna}-image` aliases they supersede
- **Capabilities**: match `*gpt-6*image*` before the generic `gpt-6` family pattern so `gpt-6-sol-image` resolves as an image model instead of inheriting the chat caps (vision/reasoning/1.05M window) and losing `imageOutput`

# v0.5.109 (2026-10-23)

## Features
- **Combos**: add Smart Router (System One) evaluation with adaptive session stickiness (Smart Switch, Strict Lock, Per-Turn) to retain prompt cache; introduce SmartPolicyModal and System One router picker in dashboard (#4975)
- **Combos**: add search box for combo list with case-insensitive filtering by name and model IDs, filtered count, clear action, and selective bulk actions (#9b4ea9e)
- **Image & MITM**: support reference image inputs (base64 and data URIs) for Gemini and Antigravity image generation; ensure MITM directory is auto-created on startup (#4981)
- **Web Providers**: add web provider executors (`deepseek-web`, `gemini-web`, `muse-web`, `chatgpt-web`, `uc-web`, `veoaifree-web`), shared browser pool (`browserPool`), TLS impersonation via `wreq-js` for `grok-web`, lazy runtime installer for Playwright/wreq-js, and browser session cookie capture (#38a0c44)
- **Providers**: add SenseNova provider support (`sensenova-6.8-flash-lite`, U1.5 image models) with image configuration options and connection validation (#5079)
- **Ollama**: support System One decision models (`clef`, `clef-flash`) with host path normalization (#4731)
- **RTK**: support user-authored custom system prompt injected across OpenAI, Responses, Claude, Gemini, and Kiro request shapes (#8a84204)
- **STT**: add Codex OAuth transcription provider (`cx/transcribe`), reusing existing Codex OAuth chat connections with 24 kHz PCM16 WAV conversion and bounded private temp files (#5074)

## Fixes
- **CodeBuddy**: send the plugin's request/conversation id headers (`X-Request-ID`, `X-Conversation-ID`, `X-Conversation-Request-ID`, `X-Conversation-Message-ID`) on CN and intl chat requests — without them the gateway's channel check rejects every call with `400 / 11128 "request illegal"`
- **CodeBuddy**: align the `#5024` backoff tests with the current request-scoped contract — `checkFallbackError` reports `requestScoped: true` for unclassified 4xx, and a combo now advances past a malformed CodeBuddy body instead of stopping on the first member
- **Combos**: advance past request-scoped 4xx rejections (validation, unsupported parameter, context overflow) instead of terminating combo (#5057)
- **Combos**: fall through to next member when streaming response returns HTTP 200 but produces zero content frames (#ca7b540)
- **Combos**: try next model when provider returns HTTP 400 for insufficient credits or balance too low (#4713)
- **Antigravity**: dynamically resolve unadorned models to tiered variants from client `reasoning_effort` (#82aeb90)
- **Antigravity**: update User-Agent to `hub/2.24.0` resolving HTTP 404 on Gemini 4 Argon; add `gemini-4-argon-medium` and `gemini-4-argon-low` tiers, including them in quota tracking (#4816)
- **OpenCode**: send `reasoning_effort` instead of `thinking` object for `glm-5.3-flash-free` to prevent upstream 400 rejection (#32c5f30)
- **OpenCode Free**: honor `low|high|max` reasoning efforts for `oc/deepseek-v4.1-flash-free` instead of collapsing `low` to `high` (#313559f)
- **OpenCode Free**: full reasoning support for `oc/mimo-v2.6-flash-free` across plain OpenAI `reasoning_effort` enum and SSE aggregation / translators (#b833128)
- **Transports**: allow transports to declare thinking format; nest `reasoning:{effort,summary}` for OpenCode Go and Muse on `/responses` routes (#3014)
- **Streaming**: synthesize missing `id` on streamed tool-call fragments so strict OpenAI clients do not abort (#4992)
- **Streaming**: restore original caller tool names on OpenAI passthrough path when renamed by OpenCode fingerprinting (#4986, #4994)
- **DB**: strip NUL bytes from bound strings across all SQLite drivers to prevent write errors or truncation on raw binary values (#5055, #4917)
- **Usage**: support `/api/balance` for Ollama Cloud quota tracking (session 5h, weekly 7d resets, allowance/credits) (#5026)
- **CommandCode**: resolve short plan IDs (`go`, `individual-go-v1`) with 10-credit cap, colored percentages, and dedicated `/alpha/whoami` connection probe (#4a76b8d)
- **CodeBuddy**: back off and advance combo on international connection errors (HTTP 400 "request illegal" / "conversation id missing") (#5024)
- **Codex**: skip ChatGPT Free accounts for image generation and use Go-compatible `gpt-5.6-terra` main model (#b08f12d)
- **Qoder**: treat 10605 queue capacity signals as transient rather than billing blocks; add static model config for Sonus/Cantus; restore `PROVIDER_CAPABILITIES` table (#2720cd2)
- **Capabilities**: advertise 500k context window for Grok 4.7 matching upstream limit (#b065531)
- **GitHub**: refresh Copilot fallback model catalog with current models and set default fallback to `gpt-5-mini` (#dbdbb64)
- **OpenAI**: strip and rename `max_tokens` to `max_completion_tokens` to prevent 400 rejections on modern models (#7c42d8f)
- **Kiro**: normalize Anthropic model IDs and snapshot dates to Kiro-accepted upstream aliases; fix MiniMax casing to `minimax-m2.5` (#3ce2b82)
- **Headroom**: compress native Gemini, Antigravity, and Responses tool output text (#4070)
- **Headroom**: support native CommandCode requests stored under `params.messages` (#4552)
- **Security**: bump `undici` to 7.30.1 and bind Headroom port to `127.0.0.1` in docker-compose.yml (#08ef047)
- **Docker**: pin `node:22.23.4-alpine` and `.nvmrc` to address October 2026 security CVEs (CVE-2026-111497) (#32a064e)
- **Dependencies**: upgrade Monaco editor to 0.57.0 (DOMPurify 3.4.15) and pin CDN loader copy (#5883110)
- **Dashboard**: clarify API Key Created modal guidance that keys can be viewed or copied later from the list (#a3ca2f9)
- **Media Providers**: keep connection card for OAuth providers with API-key media lanes (#00dd3df)
- **Search**: reset regex state between model matches in search filters (#5853a88)
- **Pi Settings**: declare `existingProvider` before use in POST handler to prevent ReferenceError 500 (#342ecb0)
- **Tests**: triage master test suite (GLM-5.2 effort, gpt-6.1-sol codex capabilities, image SSRF mocks, refresh known-fails) (#b6a9ca4)

# v0.5.104 (2026-10-15)

## Features
- **Gemini**: add Gemini 4 Argon (`gemini`/`vertex`, plus a `high` tier on Antigravity) — non-dismissible gemini-level thinking, 1M context, Vertex defaults to `global` location
- **Usage**: Cursor IDE quota via DashboardService (spend + request buckets) (#4689)
- **Cursor**: resolve Auto (Server Picks) to the account's default agent model (#4692)
- **Quota**: anchored auto-ping schedule at fixed local times with timezone/DST support and schedule modal (#4848); unify mode selection into a 3-way toggle, default timezone to local, bring schedule config to the quota page
- **Providers**: add Nous Research OAuth + free-tier provider
- **UI**: model picker regex/negation search, Select/Deselect All, provider filtering, and per-provider wildcards

## Fixes
- **Streaming**: fill a missing `id` on streamed tool-call fragments so strict OpenAI-compatible clients stop aborting the turn with "Expected 'id' to be a string" (#4992)
- **OpenCode**: restore the caller's tool name on the openai→openai passthrough path, so a fingerprint-renamed tool (`read` → `read_client`) no longer reaches the client as a tool it never declared (#4986, #4994)
- **Nous**: add missing attribution tags to API-key requests through compatible Chat Completions connections, preserving caller tags and identities (#4745)
- **Cursor**: recover long sessions from empty AgentService turns (#4690); hold strictProxy on the AgentService h2 path (#4696)
- **OpenCode**: encode inverted timestamp in translated session IDs so non-OpenCode clients pass Zen free-tier checks (#4780); inject `reasoning_content` placeholder for Zen multi-turn chats (#4805); move free tier to `/inference/v1` with the v2 client fingerprint (#4842)
- **OpenCode Zen**: use attested free-tier identity for `-free` models on keyed lane (#4784)
- **OpenCode Go**: route `claude-haiku-5-5` to `/messages` with adaptive thinking (#4727); drop `response_format` for the deepseek family (relay rejects with a bare 400)
- **Capabilities**: add missing OpenCode Free reasoning entries (space-bunny & co) so `reasoning_effort` stops being silently stripped; advertise PDF input for current Claude models (#4761)
- **Combos**: fallback when a model returns HTTP 200 with zero usable content (#4750)
- **Qoder**: surface add-on (free-credit promo) quota in the quota tracker (#4758)
- **Translator**: return Claude messages for forced SSE JSON responses (#4789)
- **Vertex**: honor API-key project/location for Gemini 4 Argon (#4821)
- **GitHub**: route Copilot embeddings to `api.githubcopilot.com` (#4793)
- **Codex**: drop retired gpt-5.5 from registry, image, and auto-ping; CLI preset default to `gpt-6.1-sol`
- **Gemini**: drop sampling params and order functionResponse-last for Gemini 4 (#4802)
- **Models**: expose no-auth free providers in `/v1/models`; prune custom models on node deletion
- **Usage**: token fallback for `input_tokens` rows in 24h/today stats; stable key masking
- **Dashboard**: unclip proxy dropdown and tooltips via body portal

# v0.5.99 (2026-10-08)

## Features
- **Antigravity**: refresh model catalog with Gemini 3.8 Flash (High/Medium/Low), Gemini 3.6 Flash, and Gemini 3.1 Pro High; remove deprecated 3.5/3-flash models; update MITM default to `gemini-3.8-flash-medium`
- **Antigravity**: add Claude Sonnet 5.5 and Opus 5.5 support with reasoning effort variants, pricing, and family quota routing
- **Bedrock**: add Amazon Bedrock (`bedrock` and `bedrock-xai`) provider with static keys, AWS SSO profiles, native SigV4 signer, and shared EventStream decoder (#4157)
- **Hermes**: per-profile configuration across API, Dashboard card, and CLI menu with bulk apply, scoped reset, and auxiliary roles (#4660)
- **Hermes**: audio transcription via 9router — an "Audio STT" toggle in the card points the profile's `stt.openai.base_url` at `/v1/audio/transcriptions` with an STT-kind model picker (#4763)
- **API Keys**: per-API-key access control — restrict keys to allowed combos and models via interactive modal
- **ElevenLabs**: add Scribe speech-to-text support (#4537)
- **Proxy Pools**: add Netlify serverless relay proxy pool with digest-deploy API and dashboard management modal
- **Providers**: add MiniMax Code (`mcode`) credits provider
- **System One**: support Cloudflare AI `clef-flash` endpoint
- **Codebuddy CN**: sync catalog with 2026-09-30 server config
- **Dashboard**: open 9Remote sidebar item directly to website

## Fixes
- Avoid Headroom compression warnings caused by large unchanged tool schemas (#4809).
- **Dashboard**: fix mobile layouts for API Keys card (alignment, code wrap), header breadcrumbs (overflow collision), model chips (full width, break-all), and Claude CLI settings
- **Gemini**: do not treat properties map as schema node when tool parameter is named `properties` (#4620); rename `$ref` keys in `functionResponse` payloads
- **Translator**: uniquify duplicate `tool_call_ids` for Gemini (#4532)
- **Capabilities**: mark GLM-5.3 as unable to disable thinking (#4656); correct GLM-5.2/5.3 context window to 1M (#4544)
- **Combos**: show compatible node models in picker without an active connection (#4659)
- **CLI**: take `connect` models from server; add `show`, `--save`, Pi and Oh My Pi; store full model IDs in TUI combos
- **Kimi**: route Responses clients to Kimi Code `/responses` endpoint
- **Cursor**: forward reasoning effort to AgentService Run; reject empty turns without successful stop
- **Codex**: preserve explicit tool strict flags; track exact image token usage
- **Ollama**: report `prompt_eval_cached_count` as cached tokens in usage tracking
- **Muse**: route Responses-only models to declared transport and nest reasoning effort
- **TTS**: accept server model and voice in self-hosted example

# v0.5.95 (2026-10-01)

## Features
- **Hermes**: sync the auxiliary role picker with Hermes 0.21.5 (`hermes_cli/config_defaults.py`) — add TTS Audio Tags, Triage Specifier, Kanban Decomposer, Profile Describer, Review and Goal Judge; drop Web Extract, which stopped calling an LLM
- **CLI**: Hermes profile selection in the settings menu — per-profile status header, Quick Setup and Reset scoped to the picked profile, plus "Apply to All Profiles"
- **Dashboard**: per-profile Hermes config — profile selector with status dots and run command, Apply/Reset scoped to the selected profile, per-profile Manual Config paths, and an "Apply to All Profiles" action
- **Hermes**: profile-aware settings API — target a profile with `?profile=`/body, list them via `GET /api/cli-tools/hermes-profiles`, and apply endpoint + API key to every profile in one call (`applyToAll`)
- **Providers**: add Meta Muse provider with OAuth login and model catalog; add v1m System One provider
- **GLM**: add Z.ai OAuth login to GLM Coding (dual-auth)
- **Codex**: add GPT-6.1 Sol; expose 1M context variants for GPT-6 and GPT-5.6; add gpt-daybreak/reserve models and route bare `gpt-5.x`/`gpt-6.x` slugs to codex
- **Claude**: add Claude Sonnet 5.5 (plus `claude-opus-5.5` models in the Kiro registry)
- **CLI**: add `connect` command for remote 9Router servers
- **Providers**: per-provider custom header overrides from the registry
- **Agnes**: seed the 2.5/3.0 model ids in the registry
- **Usage**: sync `?provider=` URL param with provider filter for bookmarkable deep links (#4395)
- **Dashboard**: drop NEW badges in sidebar, mark 9Remote as HOT

## Fixes
- **Hermes**: stop breaking the config write when an earlier save left the `model: ""` sentinel behind (duplicate-key handling in `config.yaml`)
- **Claude**: preserve intentional prefill from non-messages[] source formats; keep a trailing user turn so cleanup never yields assistant prefill
- **Claude**: cache a tool loop's final tool results with the 4th breakpoint
- **Claude**: resolve Sonnet 5.x to adaptive thinking so no forged thinking placeholders are sent; inject unsigned thinking placeholders for opencode-go DeepSeek `/messages` (#4436)
- **Thinking**: add `xhigh` to claude-adaptive thinking levels
- **Claude**: keep a user turn whose only block is `container_upload`
- **Capabilities**: publish real GPT-6/GPT-5.4+ context windows and combo token limits
- **Responses**: wait for real usage before emitting `response.completed`, bounded by a 3s watchdog
- **Codex**: stop refresh-token reuse that logs accounts out on auto-ping; preserve hosted web search on GPT-6 Sol/Luna; remove ghost models
- **Grok CLI**: send Grok CLI 1.0.44 so proxy stops returning HTTP 426
- **Proxy**: auto-fallback to insecure TLS on self-signed cert errors; hold strictProxy when no proxy resolves
- **Translator**: strip `errorMessage` and other non-standard schema keywords from Gemini tool schemas; dedupe same-name tools for DeepSeek models (#3333)
- **Codebuddy**: parse the 6004 rate limit error and extract `resetsAtMs`; forward `recurring` for codebuddy-intl quota packs (#4422)
- **CLI Tools**: replace `sk_9router` placeholder with first active dashboard API key
- **Dashboard**: exclude hidden providers from usage stats provider list
- **Capabilities**: add deepseek-v4-1-flash vision alias; add zed to live catalog providers

