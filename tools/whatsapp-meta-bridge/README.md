# WhatsApp Meta AI bridge

OpenAI-compatible endpoint that lets 9router (or any OpenAI client) drive
**Meta AI over WhatsApp**.

```
9router  ->  POST http://127.0.0.1:8788/v1/chat/completions  ->  whatsmeow  ->  WhatsApp
                                                                  <-  Meta AI (867051314767696@bot)
```

The provider `metaai-wa` in `open-sse/providers/registry/metaai-wa.js` points at
this process. There is no API key involved: the bridge *is* the credential, and
it only exists while it is running.

**Nothing about your account lives in git.** The linked-device session in
`wametaai.db` is created on first pairing, ignored by git, and must stay on the
machine that runs the bridge. Every user pairs their own WhatsApp account, so a
clone of this repo arrives with no session at all.

## Why whatsmeow rather than Baileys

Meta AI is not a phone-number contact; it is a **bot JID**, `867051314767696@bot`.
Delivering to a bot requires two things on the outgoing stanza:

- a `<bot>` node appended to the message content
- an HKDF-derived `BotMessageSecret` (`applyBotMessageHKDF` over the message secret)

Baileys implements neither. The failure is quiet and misleading: WhatsApp
server-acks the message (`status: 2`) and never delivers it, so it sits on one
grey tick and Meta AI never answers. whatsmeow supports both
(`types.NewMetaAIJID` is exactly that JID, `send.go` sets `isBotMode` when the
target `IsBot()`), which is why this bridge uses it.

## Build and pair

Go 1.24+ and a C toolchain, because `go-sqlite3` is cgo:

```bash
cd tools/whatsapp-meta-bridge
CGO_ENABLED=1 go build -o wametaai .
```

Pair a phone. Start the bridge, open **Providers > Meta AI (WhatsApp)** in 9router,
type the number in international format and press **Send code**:

```bash
./wametaai            # serves http://127.0.0.1:8788/v1
```

The dashboard shows an 8-character code next to the number. Enter it under
**WhatsApp > Linked devices > Link with phone number** on the account you want
Meta AI to answer from. The card stays on "Not linked" until the phone confirms
and WhatsApp reports the device as paired; only then does the provider answer
requests. The session is written to `wametaai.db`, so later runs need no code.

Headless provisioning (CI, a container without a browser) can skip the
dashboard: `WA_PHONE=<country code + number, digits only> ./wametaai` prints the
same code to stdout.

Run it under systemd, tmux or any supervisor if it should survive reboots.

## Point 9router at it

The registry default already matches (`http://127.0.0.1:8788/v1`, no auth). If
the bridge listens somewhere else, set the override in 9router's environment
instead of editing the provider:

```bash
META_AI_BRIDGE_URL=http://127.0.0.1:20131/v1
```

Then pick **Meta AI (WhatsApp)** from the Bridge Providers shelf and send a
request. `GET /v1/models` on the bridge lists the single model id `meta-ai`.

The variable accepts either the bridge root (`http://127.0.0.1:20131`) or the
full completion URL; 9router appends `/v1/chat/completions` when it is missing.

## Tool calling

Meta AI has no native function calling, so the bridge supplies it. When a
request carries `tools`, it renders each name, description and JSON Schema into
the prompt and asks for one fenced object:

```json
{"tool": "<name>", "args": {...}}
```

The reply is parsed back into a real OpenAI `tool_calls` message with
`finish_reason: "tool_calls"`, on both the JSON and SSE paths, so 9router and
downstream clients see ordinary function calling (`tools: true` is declared for
this provider in `open-sse/providers/capabilities.js`). Prior turns are replayed
as `[ASSISTANT ran tool]` / `[TOOL RESULT]` so the model can see what already ran.

Reliability is prompted rather than native: a consumer assistant may answer in
prose where a tool call was wanted, and that turn stalls instead of recovering.

## Env

| var | default | |
|---|---|---|
| `WA_PORT` | `8788` | HTTP port |
| `WA_HOST` | `127.0.0.1` | bind address; loopback unless you really know why |
| `WA_PHONE` | — | pairing only |
| `WA_QUIET_MS` | `6000` | reply is complete after this much silence |
| `WA_GRACE_MS` | `18000` | extra wait when the reply looks unfinished |
| `WA_TIMEOUT_MS` | `120000` | hard cap per request |
| `WA_MAX_CHARS` | see `main.go` | prompt trim threshold |
| `WA_MAX_TOOL_RESULT` | see `main.go` | tool-result clip |
| `WA_SCRATCH_DIR` | `opencode` | scratch path rewritten out of tool schemas |
| `WA_DEBUG` | — | `1` for verbose logs |

## Limits

| | |
|---|---|
| tool calls | prompted, not native |
| streaming | buffered, then emitted as one chunk; Meta AI streams by editing a single message |
| system prompt | folded into a flattened transcript, no separate system role |
| conversation state | one WhatsApp thread, so history is resent each turn |
| concurrency | serialized, a single thread cannot serve parallel calls |
| context | a WhatsApp text message caps near 65k characters (~16k tokens); the bridge trims the middle of oversized prompts |
| latency | about one ~7s round trip per turn |
| account | unofficial client, against WhatsApp's terms; the number can be banned |

## Security

The bridge holds a live WhatsApp session and speaks plain HTTP, so it binds
loopback only. Never expose `8788` through a tunnel or reverse proxy: anyone who
can reach it can read and send WhatsApp messages as the paired account.
