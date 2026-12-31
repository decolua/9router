# Count Responses input tokens

POST /v1/responses/input_tokens with a 9Router key and an OpenAI connection.

```json
{"model":"openai/gpt-4.1","input":"Hello","instructions":"Be brief"}
```

Bare OpenAI model IDs also work. Inline message lists, images and tool definitions can be counted without generating a response. Stored conversations, previous responses, file IDs and generation-only options are excluded. The response includes input_tokens.

[OpenAI token counting](https://developers.openai.com/api/docs/guides/token-counting)
