# Codex Read Aloud (experimental)

`POST /v1/audio/speech` accepts `{"model":"cx/speak","input":"Text to read"}` (also `codex/speak`) using a connected Codex OAuth account. The router's normal API-key requirement and per-key model access policy apply. The request accepts only `model` and `input`; voice, response format, and other speech options are not supported. Input is whitespace-normalized and limited to 4,096 Unicode code points. The response is binary audio, normally AAC, with the upstream audio content type and `Cache-Control: no-store`.

This uses ChatGPT's undocumented read-aloud endpoint, not the OpenAI audio API. It is experimental and can change or stop working without notice. It uses the selected account's proxy settings and refreshes its OAuth token when needed. Upstream errors are sanitized. No account credentials should be included in client requests or logs.

Example (replace the 9Router API key as appropriate):

```sh
curl http://localhost:20128/v1/audio/speech \
  -H 'Authorization: Bearer YOUR_9ROUTER_API_KEY' \
  -H 'Content-Type: application/json' \
  -d '{"model":"cx/speak","input":"Hello world"}' \
  --output speech.aac
```
